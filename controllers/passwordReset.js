/* ─────────────────────────────────────────────────────────────────────
   Password reset links.

   Two ways to get one:
     • "Forgot password?" on the sign-in page e-mails a link to the
       account's address (valid RESET_LINK_MINUTES, default 30);
     • an admin makes one in Users & Roles and shares it, e.g. on
       WhatsApp (valid RESET_LINK_ADMIN_HOURS, default 24).

   A link works once. Only a SHA-256 of its token is stored. A new link
   cancels the user's older unused ones, and so does any password change
   (links remember the user's token_version). Using a link sets the
   password and signs the user out on every device.
   ───────────────────────────────────────────────────────────────────── */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pool   = require('../middleware/db');
const mailer = require('../services/mailer');
const { withTransaction } = require('../helpers/tx');
const { asyncHandler, badRequest, forbidden, notFoundError, AppError } = require('../helpers/http');
const { toId, toText } = require('../helpers/validate');
const { checkPasswordStrength, withStaffWrite } = require('./users');

const TABLE_USERS    = process.env.TABLE_USERS || 'users';
const TABLE_ROLES    = process.env.TABLE_ROLES || 'roles';
const SALT_ROUNDS    = parseInt(process.env.SALT_ROUNDS, 10) || 10;
const EMAIL_MINUTES  = parseInt(process.env.RESET_LINK_MINUTES, 10) || 30;
const ADMIN_HOURS    = parseInt(process.env.RESET_LINK_ADMIN_HOURS, 10) || 24;
const EMAIL_COOLDOWN = 60;   // seconds between two e-mails to the same account
const KEEP_DAYS      = 90;   // old links are deleted after this
const TOKEN_RX       = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

const SENT_MESSAGE =
  'If that account has an email address, a reset link is on its way. Check the inbox and spam folder.';

const LINK_ERRORS = {
  RESET_LINK_INVALID:  'This reset link is not valid. Open the whole link from the message, or ask for a new one.',
  RESET_LINK_USED:     'This reset link has already been used. Ask for a new one if you still need it.',
  RESET_LINK_REPLACED: 'A newer reset link was made for this account. Use the newest one.',
  RESET_LINK_STALE:    'The password was changed after this link was made, so it no longer works. Ask for a new one if you still need it.',
  RESET_LINK_EXPIRED:  'This reset link has expired. Ask for a new one.'
};
const linkError = code => new AppError(410, code, LINK_ERRORS[code]);

const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');

/* Where the POS is opened, for links in e-mails. Never taken from the
   request: a forged Host header must not be able to redirect a link. */
function appUrl() {
  const url = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/\s]+/.test(url) ? url : null;
}

/* A new link for the user; their older unused links stop working. */
async function createLink(userId, { minutes, actor = null, email = null, ip = null }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const createdBy = actor?.user_id ?? null;
  const write = actor ? fn => withStaffWrite(actor, null, fn) : withTransaction;
  return write(async (client) => {
    // Serialize with owner provisioning and bind email links to the current address.
    const { rows: users } = await client.query(
      `SELECT u.user_name, u.is_super_admin, u.email, u.cafe_id, u.shop_id, r.role_type
         FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id
        WHERE u.id = $1 FOR UPDATE OF u`, [userId]);
    if (!users.length || (!createdBy && users[0].email !== email)) throw notFoundError('User not found');
    if (createdBy && users[0].is_super_admin) throw forbidden('The Super Admin account is protected');
    if (actor && (users[0].cafe_id !== actor.cafe_id ||
        (!actor.is_super_admin && (users[0].shop_id !== actor.shop_id || users[0].role_type === 'Admin')))) {
      throw notFoundError('User not found');
    }
    await client.query(
      `UPDATE password_resets SET revoked_at = NOW()
        WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [userId]);
    const { rows } = await client.query(
      `INSERT INTO password_resets (user_id, token_hash, user_token_version, created_by, created_ip, expires_at)
       SELECT id, $2, token_version, $3, $4, NOW() + make_interval(mins => $5::int)
         FROM ${TABLE_USERS} WHERE id = $1
       RETURNING expires_at`,
      [userId, hashToken(token), createdBy, ip, minutes]);
    if (!rows.length) throw notFoundError('User not found');
    await client.query(
      `DELETE FROM password_resets WHERE created_at < NOW() - make_interval(days => $1::int)`, [KEEP_DAYS]);
    return { token, expiresAt: rows[0].expires_at, userName: users[0].user_name };
  });
}

/* The link for `token`, or the reason it cannot be used. */
async function findLink(token, client = pool, { lock = false } = {}) {
  if (typeof token !== 'string' || !TOKEN_RX.test(token)) throw linkError('RESET_LINK_INVALID');
  const { rows } = await client.query(
    `SELECT pr.id, pr.user_id, pr.expires_at, pr.used_at, pr.revoked_at,
            pr.expires_at <= NOW() AS expired,
            pr.user_token_version, pr.user_token_version <> u.token_version AS stale, u.user_name
       FROM password_resets pr
       JOIN ${TABLE_USERS} u ON u.id = pr.user_id
      WHERE pr.token_hash = $1
      ${lock ? 'FOR UPDATE OF pr' : ''}`,
    [hashToken(token)]);
  const link = rows[0];
  if (!link)           throw linkError('RESET_LINK_INVALID');
  if (link.used_at)    throw linkError('RESET_LINK_USED');
  if (link.revoked_at) throw linkError('RESET_LINK_REPLACED');
  if (link.stale)      throw linkError('RESET_LINK_STALE');
  if (link.expired)    throw linkError('RESET_LINK_EXPIRED');
  return link;
}

/* Same matching as sign-in: an exact e-mail wins; a username counts only
   when exactly one user has it. */
async function findAccount(login) {
  const { rows } = await pool.query(
    `SELECT id, user_name, email, (LOWER(email) = LOWER($1)) AS email_match
       FROM ${TABLE_USERS}
      WHERE LOWER(email) = LOWER($1) OR LOWER(user_name) = LOWER($1)`,
    [login]);
  return rows.find(r => r.email_match) || (rows.length === 1 ? rows[0] : null);
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function resetEmail(user, url) {
  const name = escapeHtml(user.user_name);
  return {
    to: user.email,
    subject: "Reset your Kovais Brew POS password",
    text:
`Hello ${user.user_name},

Someone asked to reset the password of your Kovais Brew POS account (${user.user_name}).
To choose a new password, open this link within ${EMAIL_MINUTES} minutes:

${url}

The link works once. If you did not ask for this, ignore this email: your password stays the same.`,
    html:
`<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e5e5e5;border-radius:10px;color:#333;line-height:1.55">
  <h2 style="margin:0 0 12px;color:#18181b">Reset your password</h2>
  <p>Hello ${name},</p>
  <p>Someone asked to reset the password of your Kovais Brew POS account (<b>${name}</b>).
     To choose a new password, open this link within ${EMAIL_MINUTES} minutes:</p>
  <p style="text-align:center;margin:24px 0">
    <a href="${escapeHtml(url)}" style="background:#ea580c;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Choose a new password</a>
  </p>
  <p style="font-size:13px;color:#666">Or copy this address into your browser:<br><span style="word-break:break-all">${escapeHtml(url)}</span></p>
  <p style="font-size:13px;color:#666">The link works once. If you did not ask for this, ignore this email: your password stays the same.</p>
</div>`
  };
}

/* ── POST /password/forgot  { login }  (public) ────────────────────── */
const forgotPassword = asyncHandler(async (req, res) => {
  const login = toText(req.body?.login ?? req.body?.email, 255);
  if (!login) throw badRequest('MISSING_LOGIN', 'Enter your username or email');
  const base = appUrl();
  if (!base || !mailer.isConfigured()) {
    throw new AppError(503, 'EMAIL_RESET_OFF', 'Reset by email is not set up. Ask an admin for a reset link.');
  }

  // Answer first, and the same way whether or not the account exists, so
  // neither the reply nor its timing tells anyone which accounts exist.
  res.json({ status: 'success', message: SENT_MESSAGE });

  let user = null;
  try {
    user = await findAccount(login);
    if (!user || !user.email) return;
    const { rows: recent } = await pool.query(
      `SELECT 1 FROM password_resets
        WHERE user_id = $1 AND created_by IS NULL
          AND created_at > NOW() - make_interval(secs => $2::int) LIMIT 1`,
      [user.id, EMAIL_COOLDOWN]);
    if (recent.length) return; // one e-mail a minute is enough
    const { token } = await createLink(user.id, { minutes: EMAIL_MINUTES, email: user.email, ip: req.ip });
    await mailer.send(resetEmail(user, `${base}/reset-password?token=${token}`));
  } catch (err) {
    console.error(`[${new Date().toISOString()}] password reset email for user #${user?.id ?? '?'} failed:`, err.message);
  }
});

/* ── POST /password/reset/check  { token }  (public) ───────────────── */
const checkResetLink = asyncHandler(async (req, res) => {
  const link = await findLink(req.body?.token);
  res.json({ status: 'success', data: { user_name: link.user_name, expires_at: link.expires_at } });
});

/* ── POST /password/reset  { token, password }  (public) ───────────── */
const resetPassword = asyncHandler(async (req, res) => {
  const password = req.body?.password;
  const link = await withTransaction(async (client) => {
    const found = await findLink(req.body?.token, client, { lock: true });
    checkPasswordStrength(password);
    const hash = await bcrypt.hash(password, SALT_ROUNDS);
    const { rowCount } = await client.query(
      `UPDATE ${TABLE_USERS}
          SET password = $2, token_version = token_version + 1, updated_at = NOW()
        WHERE id = $1 AND token_version = $3`,
      [found.user_id, hash, found.user_token_version]);
    if (!rowCount) throw linkError('RESET_LINK_STALE');
    await client.query(`UPDATE password_resets SET used_at = NOW() WHERE id = $1`, [found.id]);
    await client.query(
      `UPDATE password_resets SET revoked_at = NOW()
        WHERE user_id = $1 AND id <> $2 AND used_at IS NULL AND revoked_at IS NULL`,
      [found.user_id, found.id]);
    return found;
  });

  res.json({
    status: 'success',
    message: 'Password changed. Sign in with your new password.',
    data: { user_name: link.user_name }
  });
});

/* ── POST /users/:id/reset-link  (admin) ───────────────────────────── */
const createResetLink = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('User not found');
  const { token, expiresAt, userName } = await createLink(id, {
    minutes: ADMIN_HOURS * 60, actor: req, ip: req.ip
  });
  res.set('Cache-Control', 'no-store');
  res.status(201).json({
    status: 'success',
    data: { token, expires_at: expiresAt, user_name: userName }
  });
});

module.exports = { forgotPassword, checkResetLink, resetPassword, createResetLink };
