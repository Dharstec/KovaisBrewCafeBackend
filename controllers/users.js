/* ─────────────────────────────────────────────────────────────────────
   Sign-in and user administration.

   Everyone, admins included, signs in with username (or email) and
   password. Tokens carry the user's token_version; changing a password,
   role or shop bumps it, which signs that user out on every device.
   ───────────────────────────────────────────────────────────────────── */
const bcrypt = require("bcryptjs");
const jwt    = require("jsonwebtoken");
const pool   = require("../middleware/db");
const { forgetUser } = require("../middleware/auth");
const { asyncHandler, badRequest, notFoundError, conflict, AppError } = require("../helpers/http");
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
    `SELECT u.id, u.role_id, u.user_name, u.password, u.email, u.shop_id, u.token_version,
            r.role_type, r.role_behaviour, r.menu,
            (LOWER(u.email) = LOWER($1)) AS email_match
       FROM ${TABLE_USERS} u
       JOIN ${TABLE_ROLES} r ON r.id = u.role_id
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

  const { password: _hash, email_match: _m, ...userData } = user;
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
      WHERE id = $1 RETURNING token_version`,
    [user.id, hash]
  );
  forgetUser(user.id);

  // Other devices are signed out; this one gets a fresh token.
  res.json({
    status: 'success',
    message: 'Password changed. Other devices have been signed out.',
    accessToken: signToken({ ...user, token_version: updated[0].token_version })
  });
});

/* ── Admin: users ──────────────────────────────────────────────────── */

async function roleById(roleId) {
  const { rows } = await pool.query(`SELECT id, role_type FROM ${TABLE_ROLES} WHERE id = $1`, [roleId]);
  return rows[0] || null;
}

async function resolveShop(roleType, shopIdRaw, fallback) {
  if (roleType === 'Admin') return null; // admins work across every shop
  const shopId = toId(shopIdRaw) || fallback || 1;
  const { rows } = await pool.query(`SELECT id FROM shops WHERE id = $1 AND is_active = true`, [shopId]);
  if (!rows.length) throw badRequest('INVALID_SHOP', 'Choose an active shop for this user');
  return shopId;
}

async function assertUnique({ email, userName }, exceptId = null) {
  if (email) {
    const { rows } = await pool.query(
      `SELECT id FROM ${TABLE_USERS} WHERE LOWER(email) = LOWER($1) AND ($2::int IS NULL OR id <> $2)`,
      [email, exceptId]);
    if (rows.length) throw conflict('DUPLICATE_EMAIL', `A user with email ${email} already exists`);
  }
  if (userName) {
    const { rows } = await pool.query(
      `SELECT id FROM ${TABLE_USERS} WHERE LOWER(user_name) = LOWER($1) AND ($2::int IS NULL OR id <> $2)`,
      [userName, exceptId]);
    if (rows.length) throw conflict('DUPLICATE_USERNAME', `Username "${userName}" is already taken`);
  }
}

const createUser = asyncHandler(async (req, res) => {
  const body     = req.body || {};
  const userName = toText(body.user_name, 255);
  const email    = toText(body.email, 255)?.toLowerCase();
  const roleId   = toId(body.role_id);

  if (!userName) throw badRequest('INVALID_NAME', 'Username is required');
  if (!email || !EMAIL_RX.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email');
  checkPasswordStrength(body.password);
  const role = roleId && await roleById(roleId);
  if (!role) throw badRequest('INVALID_ROLE', 'Choose a role');

  await assertUnique({ email, userName });
  const shopId = await resolveShop(role.role_type, body.shop_id, req.shop_id);
  const hash   = await bcrypt.hash(body.password, SALT_ROUNDS);

  await pool.query(
    `INSERT INTO ${TABLE_USERS} (user_name, email, password, role_id, shop_id, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW())`,
    [userName, email, hash, role.id, shopId]
  );
  res.json({ status: 'success', message: 'Successfully Created' });
});

const getUsers = asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT u.id, u.user_name, u.email, u.shop_id, u.role_id,
           r.role_type, s.name AS shop_name, u.created_at
      FROM ${TABLE_USERS} u
      JOIN ${TABLE_ROLES} r ON r.id = u.role_id
      LEFT JOIN shops s ON s.id = u.shop_id
     ORDER BY u.created_at DESC`);
  res.json({ status: 'success', data: rows });
});

const updateUser = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('User not found');
  const body = req.body || {};

  const { rows: current } = await pool.query(
    `SELECT u.id, u.role_id, u.shop_id, r.role_type
       FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id WHERE u.id = $1`, [id]);
  if (!current.length) throw notFoundError('User not found');
  const before = current[0];

  const sets = [];
  const params = [id];
  const set = (col, value) => { params.push(value); sets.push(`${col} = $${params.length}`); };
  let signOut = false;

  if (body.user_name !== undefined) {
    const userName = toText(body.user_name, 255);
    if (!userName) throw badRequest('INVALID_NAME', 'Username cannot be empty');
    await assertUnique({ userName }, id);
    set('user_name', userName);
  }
  if (body.email !== undefined) {
    const email = toText(body.email, 255)?.toLowerCase();
    if (!email || !EMAIL_RX.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email');
    await assertUnique({ email }, id);
    set('email', email);
  }

  let roleType = before.role_type;
  if (body.role_id !== undefined) {
    const role = await roleById(toId(body.role_id));
    if (!role) throw badRequest('INVALID_ROLE', 'Choose a role');
    if (id === req.user_id && role.role_type !== 'Admin') {
      throw badRequest('SELF_DEMOTE', 'You cannot remove your own admin role');
    }
    roleType = role.role_type;
    if (role.id !== before.role_id) signOut = true;
    set('role_id', role.id);
  }
  if (body.role_id !== undefined || body.shop_id !== undefined) {
    const shopId = await resolveShop(roleType, body.shop_id, before.shop_id);
    if ((shopId ?? null) !== (before.shop_id ?? null)) signOut = true;
    set('shop_id', shopId);
  }
  if (typeof body.password === 'string' && body.password.length) {
    checkPasswordStrength(body.password);
    set('password', await bcrypt.hash(body.password, SALT_ROUNDS));
    signOut = true;
  }

  if (!sets.length) throw badRequest('NOTHING_TO_UPDATE', 'Nothing to update');
  if (signOut) sets.push('token_version = token_version + 1');

  await pool.query(
    `UPDATE ${TABLE_USERS} SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
  forgetUser(id);
  res.json({ status: 'success', message: signOut ? 'User updated and signed out of other sessions' : 'User updated' });
});

const deleteUser = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('User not found');
  if (id === req.user_id) throw badRequest('SELF_DELETE', 'You cannot delete your own account');

  const { rows } = await pool.query(`DELETE FROM ${TABLE_USERS} WHERE id = $1 RETURNING id`, [id]);
  if (!rows.length) throw notFoundError('User not found');
  forgetUser(id); // their open sessions stop working straight away
  res.json({ status: 'success', message: 'User deleted' });
});

/* ── Admin: roles ──────────────────────────────────────────────────── */

const getRoles = asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`SELECT id, role_type, created_at FROM ${TABLE_ROLES} ORDER BY id`);
  res.json({ status: 'success', data: rows });
});

const createRole = asyncHandler(async (req, res) => {
  const roleType = toText(req.body?.role_type, 50);
  if (!roleType) throw badRequest('INVALID_NAME', 'Role name is required');
  const { rows: existing } = await pool.query(
    `SELECT id FROM ${TABLE_ROLES} WHERE LOWER(role_type) = LOWER($1)`, [roleType]);
  if (existing.length) throw conflict('DUPLICATE_ROLE', 'A role with this name already exists');

  // As the Roles screen says: a new role starts with the Admin's menu
  // switches (admin-only APIs stay admin-only regardless).
  const { rows: base } = await pool.query(
    `SELECT role_behaviour, menu FROM ${TABLE_ROLES} WHERE role_type = 'Admin' LIMIT 1`);
  const { rows } = await pool.query(
    `INSERT INTO ${TABLE_ROLES} (role_type, role_behaviour, menu, created_at)
     VALUES ($1, $2, $3, NOW()) RETURNING id, role_type`,
    [roleType, base[0]?.role_behaviour || {}, base[0]?.menu || {}]
  );
  res.status(201).json({ status: 'success', data: rows[0] });
});

module.exports = {
  login, changeOwnPassword,
  createUser, getUsers, updateUser, deleteUser,
  getRoles, createRole,
  checkPasswordStrength
};
