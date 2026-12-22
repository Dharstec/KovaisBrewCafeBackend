/* ─────────────────────────────────────────────────────────────────────
   Sign-in and user administration.

   Everyone, admins included, signs in with username (or email) and
   password. Tokens carry the user's token_version; changing a password,
   role or shop bumps it, which signs that user out on every device.
   ───────────────────────────────────────────────────────────────────── */
const bcrypt = require("bcryptjs");
const jwt    = require("jsonwebtoken");
const pool   = require("../middleware/db");
const { withTransaction } = require("../helpers/tx");
const { asyncHandler, badRequest, forbidden, notFoundError, conflict, AppError } = require("../helpers/http");
const { toId, toText } = require("../helpers/validate");

const TABLE_USERS = process.env.TABLE_USERS || 'users';
const TABLE_ROLES = process.env.TABLE_ROLES || 'roles';
const SALT_ROUNDS = parseInt(process.env.SALT_ROUNDS, 10) || 10;
const SECRET_CODE = process.env.SECRET_CODE;
const TOKEN_TTL   = process.env.JWT_EXPIRES_IN || '365d';

if (!SECRET_CODE) {
  throw new Error("SECRET_CODE must be set (JWT signing key).");
}

const EMAIL_RX        = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD    = 8;
const DUMMY_HASH      = bcrypt.hashSync('timing-equaliser', 10);
const BAD_CREDENTIALS = 'Wrong username/email or password';

function signToken(user) {
  return jwt.sign(
    {
      user_name: user.user_name,
      email:     user.email,
      user_id:   user.id,
      role_type: user.role_type,
      shop_id:   user.shop_id ?? null,
      tv:        user.token_version ?? 0
    },
    SECRET_CODE,
    { expiresIn: TOKEN_TTL }
  );
}

function checkPasswordStrength(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw badRequest('WEAK_PASSWORD', `Password must be at least ${MIN_PASSWORD} characters`);
  }
  if (password.length > 72) {
    throw badRequest('WEAK_PASSWORD', 'Password can be at most 72 characters');
  }
}

/* ── POST /login  { login | email | username, password } ───────────── */
const login = asyncHandler(async (req, res) => {
  const body       = req.body || {};
  const identifier = toText(body.login ?? body.username ?? body.email, 255);
  const password   = typeof body.password === 'string' ? body.password : '';
  if (!identifier || !password) {
    throw badRequest('MISSING_CREDENTIALS', 'Enter your username (or email) and password');
  }

  const { rows } = await pool.query(
    `SELECT u.id, u.role_id, u.user_name, u.password, u.email, u.shop_id, u.token_version, u.is_super_admin,
            r.role_type, r.role_behaviour, r.menu, u.cafe_id, c.name AS cafe_name,
            (c.is_active AND (c.expires_on IS NULL OR c.expires_on >= CURRENT_DATE)) AS enabled,
            s.id AS default_shop_id,
            (LOWER(u.email) = LOWER($1)) AS email_match
       FROM ${TABLE_USERS} u
       JOIN ${TABLE_ROLES} r ON r.id = u.role_id AND (r.cafe_id IS NULL OR r.cafe_id = u.cafe_id)
       JOIN cafes c ON c.id = u.cafe_id
       LEFT JOIN shops s ON s.id = u.shop_id AND s.cafe_id = c.id AND s.is_active
      WHERE LOWER(u.email) = LOWER($1) OR LOWER(u.user_name) = LOWER($1)`,
    [identifier]
  );

  // An exact e-mail wins; a username only counts when exactly one user has it.
  const byEmail = rows.filter(r => r.email_match);
  const user = byEmail.length ? byEmail[0] : (rows.length === 1 ? rows[0] : null);

  if (!user && rows.length > 1) {
    throw badRequest('AMBIGUOUS_LOGIN', 'More than one account uses this username. Sign in with your email instead.');
  }

  // Compare against a dummy hash when the user is unknown, so the response
  // time does not reveal which usernames exist.
  const ok = await bcrypt.compare(password, user ? user.password : DUMMY_HASH);
  if (!user || !ok) {
    throw new AppError(401, 'INVALID_CREDENTIALS', BAD_CREDENTIALS);
  }

  if (user.is_super_admin && user.role_type === 'Admin') {
    user.shop_id = null;
    user.default_shop_id = null;
    user.menu = { side_menu: {} };
  } else {
    if (!user.enabled) throw new AppError(403, 'CAFE_INACTIVE', 'Café access has ended. Contact the provider.');
    if (!user.default_shop_id) throw new AppError(403, 'SHOP_INACTIVE', 'This outlet is unavailable. Contact the Super Admin.');
  }
  const { password: _hash, email_match: _m, enabled, ...userData } = user;
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'success',
    data: { user_data: userData, accessToken: signToken(user) }
  });
});

/* ── POST /me/password  { current_password, new_password } ─────────── */
const changeOwnPassword = asyncHandler(async (req, res) => {
  const { current_password, new_password } = req.body || {};
  checkPasswordStrength(new_password);

  const { rows } = await pool.query(
    `SELECT u.id, u.user_name, u.email, u.shop_id, u.password, r.role_type
       FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id
      WHERE u.id = $1`,
    [req.user_id]
  );
  const user = rows[0];
  if (!user) throw notFoundError('User not found');
  if (typeof current_password !== 'string' || !(await bcrypt.compare(current_password, user.password))) {
    throw badRequest('WRONG_PASSWORD', 'Current password is wrong');
  }

  const hash = await bcrypt.hash(new_password, SALT_ROUNDS);
  const { rows: updated } = await pool.query(
    `UPDATE ${TABLE_USERS}
        SET password = $2, token_version = token_version + 1, updated_at = NOW()
      WHERE id = $1 AND token_version = $3 RETURNING token_version`,
    [user.id, hash, req.token_version]
  );
  if (!updated.length) throw new AppError(401, 'SESSION_EXPIRED', 'Please sign in again');

  // Other devices are signed out; this one gets a fresh token.
  res.json({
    status: 'success',
    message: 'Password changed. Other devices have been signed out.',
    accessToken: signToken({ ...user, token_version: updated[0].token_version })
  });
});

/* ── Admin: users ──────────────────────────────────────────────────── */

const protectedAccount = () => forbidden('The Super Admin account is protected');
const reservedRole = name => name.replace(/[\s_-]+/g, '').toLowerCase() === 'superadmin';

function assignmentId(value) {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) return toId(value);
  return null;
}

async function assignableRole(req, value) {
  const id = assignmentId(value);
  if (!id) throw badRequest('INVALID_ROLE', 'Choose a role');
  const { rows } = await pool.query(`SELECT id, role_type FROM ${TABLE_ROLES} WHERE id = $1 AND (cafe_id IS NULL OR cafe_id = $2)`, [id, req.cafe_id]);
  if (!rows.length) throw badRequest('INVALID_ROLE', 'Choose a role');
  if (reservedRole(rows[0].role_type)) throw protectedAccount();
  if (!req.is_super_admin && rows[0].role_type === 'Admin') throw forbidden('Only the Super Admin can assign an Admin role');
  return rows[0];
}

function checkAccountScope(req, body) {
  if (Object.hasOwn(body, 'is_super_admin')) throw protectedAccount();
  if (body.cafe_id !== undefined && assignmentId(body.cafe_id) !== req.cafe_id) {
    throw forbidden('Choose a user in the current café');
  }
}

function assignedShop(req, value, fallback) {
  const shopId = value === undefined ? fallback : assignmentId(value);
  if (!shopId) throw badRequest('INVALID_SHOP', 'Choose an active outlet for this user');
  if (!req.is_super_admin && shopId !== req.shop_id) throw forbidden('Only the Super Admin can assign another outlet');
  return shopId;
}

// After password hashing, serialize the write with any outlet suspension or
// reassignment of the acting administrator. The owner can still manage a
// disabled account, but every new outlet assignment must be active.
function withStaffWrite(req, assignment, write) {
  return withTransaction(async client => {
    const shopId = req.is_super_admin ? assignment : req.shop_id;
    if (shopId) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM shops WHERE id = $1 AND cafe_id = $2 AND is_active FOR SHARE', [shopId, req.cafe_id]);
      if (!rowCount) throw badRequest('INVALID_SHOP', 'Choose an active outlet in the current café');
    }
    if (!req.is_super_admin) {
      const { rowCount } = await client.query(
        `SELECT 1 FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id
          WHERE u.id = $1 AND u.shop_id = $2 AND u.cafe_id = $3 AND u.token_version = $4
            AND r.role_type = 'Admin' AND NOT u.is_super_admin FOR SHARE OF u`,
        [req.user_id, req.shop_id, req.cafe_id, req.token_version]);
      if (!rowCount) throw new AppError(401, 'SESSION_EXPIRED', 'Your access has changed. Please sign in again.');
    }
    return write(client);
  });
}

// The target's token_version invalidates links *to* a transferred user.
// Also retire links that user issued to staff while administering this outlet.
async function revokeIssuedLinks(client, id) {
  await client.query(
    `UPDATE password_resets SET revoked_at = NOW()
      WHERE created_by = $1 AND used_at IS NULL AND revoked_at IS NULL`, [id]);
}

async function assertUnique({ email, userName }, cafeId, exceptId = null) {
  if (email) {
    const { rows } = await pool.query(
      `SELECT id FROM ${TABLE_USERS} WHERE LOWER(email) = LOWER($1) AND ($2::int IS NULL OR id <> $2)`,
      [email, exceptId]);
    if (rows.length) throw conflict('DUPLICATE_EMAIL', `A user with email ${email} already exists`);
  }
  if (userName) {
    const { rows } = await pool.query(
      `SELECT id FROM ${TABLE_USERS} WHERE LOWER(user_name) = LOWER($1) AND ($2::int IS NULL OR id <> $2) AND cafe_id = $3`,
      [userName, exceptId, cafeId]);
    if (rows.length) throw conflict('DUPLICATE_USERNAME', `Username "${userName}" is already taken`);
  }
}

const createUser = asyncHandler(async (req, res) => {
  const body     = req.body || {};
  checkAccountScope(req, body);
  const userName = toText(body.user_name, 255);
  const email    = toText(body.email, 255)?.toLowerCase();

  if (!userName) throw badRequest('INVALID_NAME', 'Username is required');
  if (!email || !EMAIL_RX.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email');
  checkPasswordStrength(body.password);
  const role = await assignableRole(req, body.role_id);
  const shopId = assignedShop(req, body.shop_id, req.shop_id);

  await assertUnique({ email, userName }, req.cafe_id);
  const hash   = await bcrypt.hash(body.password, SALT_ROUNDS);

  await withStaffWrite(req, shopId, async client => {
    await client.query(
      `INSERT INTO ${TABLE_USERS} (user_name, email, password, role_id, shop_id, cafe_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [userName, email, hash, role.id, shopId, req.cafe_id]
    );
  });
  res.json({ status: 'success', message: 'Successfully Created' });
});

const getUsers = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT u.id, u.user_name, u.email, u.shop_id, u.role_id, u.is_super_admin,
           r.role_type, s.name AS shop_name, s.is_active AS shop_active, u.created_at
      FROM ${TABLE_USERS} u
      JOIN ${TABLE_ROLES} r ON r.id = u.role_id
      LEFT JOIN shops s ON s.id = u.shop_id
     WHERE u.cafe_id = $1 AND ($2 OR (u.shop_id = $3 AND NOT u.is_super_admin AND r.role_type <> 'Admin'))
     ORDER BY u.is_super_admin DESC, u.created_at DESC`, [req.cafe_id, req.is_super_admin, req.shop_id]);
  res.json({ status: 'success', data: rows });
});

const updateUser = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('User not found');
  const body = req.body || {};

  checkAccountScope(req, body);
  const { rows: current } = await pool.query(
    `SELECT u.id, u.role_id, u.shop_id, u.is_super_admin, u.token_version, r.role_type
       FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id WHERE u.id = $1 AND (u.cafe_id = $2 OR u.is_super_admin)`, [id, req.cafe_id]);
  if (!current.length) throw notFoundError('User not found');
  const before = current[0];
  if (before.is_super_admin) throw protectedAccount();
  if (!req.is_super_admin && (before.shop_id !== req.shop_id || before.role_type === 'Admin')) {
    throw notFoundError('User not found');
  }

  const sets = [];
  const params = [id, req.cafe_id, before.role_id, before.shop_id, before.token_version];
  const set = (col, value) => { params.push(value); sets.push(`${col} = $${params.length}`); };
  let signOut = false;

  if (body.user_name !== undefined) {
    const userName = toText(body.user_name, 255);
    if (!userName) throw badRequest('INVALID_NAME', 'Username cannot be empty');
    await assertUnique({ userName }, req.cafe_id, id);
    set('user_name', userName);
  }
  if (body.email !== undefined) {
    const email = toText(body.email, 255)?.toLowerCase();
    if (!email || !EMAIL_RX.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email');
    await assertUnique({ email }, req.cafe_id, id);
    set('email', email);
    signOut = true;
  }

  const roleId = body.role_id === undefined ? before.role_id : (await assignableRole(req, body.role_id)).id;
  if (body.role_id !== undefined) set('role_id', roleId);
  const shopId = assignedShop(req, body.shop_id, before.shop_id);
  if (shopId !== before.shop_id) set('shop_id', shopId);
  const accessChanged = roleId !== before.role_id || shopId !== before.shop_id;
  if (accessChanged) signOut = true;
  if (typeof body.password === 'string' && body.password.length) {
    checkPasswordStrength(body.password);
    set('password', await bcrypt.hash(body.password, SALT_ROUNDS));
    signOut = true;
  }

  if (!sets.length) throw badRequest('NOTHING_TO_UPDATE', 'Nothing to update');
  if (signOut) sets.push('token_version = token_version + 1');

  const assignment = body.shop_id !== undefined || body.role_id !== undefined ? shopId : null;
  await withStaffWrite(req, assignment, async client => {
    // A concurrent promotion, move or session revocation invalidates the
    // authority just checked, including when this update only sets a password.
    const { rowCount } = await client.query(
      `UPDATE ${TABLE_USERS} SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $1 AND cafe_id = $2 AND NOT is_super_admin AND role_id = $3
          AND shop_id IS NOT DISTINCT FROM $4 AND token_version = $5`, params);
    if (!rowCount) throw conflict('USER_CHANGED', 'This account has changed. Refresh the user list and try again.');
    if (accessChanged && before.role_type === 'Admin') await revokeIssuedLinks(client, id);
  });
  res.json({ status: 'success', message: signOut ? 'User updated and signed out of other sessions' : 'User updated' });
});

const deleteUser = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('User not found');
  if (id === req.user_id) throw badRequest('SELF_DELETE', 'You cannot delete your own account');

  await withStaffWrite(req, null, async client => {
    const { rows } = await client.query(
      `SELECT u.is_super_admin FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id
        WHERE u.id = $1 AND (u.is_super_admin OR
          (u.cafe_id = $2 AND ($3 OR (u.shop_id = $4 AND r.role_type <> 'Admin'))))
        FOR UPDATE OF u`, [id, req.cafe_id, req.is_super_admin, req.shop_id]);
    if (!rows.length) throw notFoundError('User not found');
    if (rows[0].is_super_admin) throw protectedAccount();
    // Deletion would clear created_by, so revoke links before the FK runs.
    await revokeIssuedLinks(client, id);
    await client.query(`DELETE FROM ${TABLE_USERS} WHERE id = $1`, [id]);
  });
  res.json({ status: 'success', message: 'User deleted' });
});

async function rejectMissingOrProtected(id) {
  const { rowCount } = await pool.query(`SELECT 1 FROM ${TABLE_USERS} WHERE id = $1 AND is_super_admin`, [id]);
  if (rowCount) throw protectedAccount();
  throw notFoundError('User not found');
}

const revokeSessions = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('User not found');
  const { rowCount } = await pool.query(
    `UPDATE ${TABLE_USERS} SET token_version = token_version + 1, updated_at = NOW()
      WHERE id = $1 AND NOT is_super_admin`, [id]);
  if (!rowCount) await rejectMissingOrProtected(id);
  res.json({ status: 'success', message: 'Sessions revoked' });
});

/* ── Admin: roles ──────────────────────────────────────────────────── */

const getRoles = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, role_type, created_at FROM ${TABLE_ROLES}
      WHERE (cafe_id IS NULL OR cafe_id = $1) AND ($2 OR role_type <> 'Admin') ORDER BY id`,
    [req.cafe_id, req.is_super_admin]);
  res.json({ status: 'success', data: rows });
});

const createRole = asyncHandler(async (req, res) => {
  const roleType = toText(req.body?.role_type, 50);
  if (!roleType) throw badRequest('INVALID_NAME', 'Role name is required');
  if (reservedRole(roleType)) throw forbidden('Super Admin is reserved for the owner');
  if (['admin', 'user', 'manager'].includes(roleType.toLowerCase())) {
    throw conflict('DUPLICATE_ROLE', 'This name is reserved for a built-in role');
  }
  const { rows: existing } = await pool.query(
    `SELECT id FROM ${TABLE_ROLES} WHERE LOWER(role_type) = LOWER($1) AND (cafe_id IS NULL OR cafe_id = $2)`, [roleType, req.cafe_id]);
  if (existing.length) throw conflict('DUPLICATE_ROLE', 'A role with this name already exists');

  // As the Roles screen says: a new role starts with the Admin's menu
  // switches (admin-only APIs stay admin-only regardless).
  const { rows: base } = await pool.query(
    `SELECT role_behaviour, menu FROM ${TABLE_ROLES} WHERE role_type = 'Admin' LIMIT 1`);
  const { rows } = await pool.query(
    `INSERT INTO ${TABLE_ROLES} (role_type, role_behaviour, menu, cafe_id, created_at)
     VALUES ($1, $2, $3, $4, NOW()) RETURNING id, role_type`,
    [roleType, base[0]?.role_behaviour || {}, base[0]?.menu || {}, req.cafe_id]
  );
  res.status(201).json({ status: 'success', data: rows[0] });
});

module.exports = {
  login, changeOwnPassword,
  createUser, getUsers, updateUser, deleteUser, revokeSessions,
  getRoles, createRole,
  checkPasswordStrength, withStaffWrite
};
