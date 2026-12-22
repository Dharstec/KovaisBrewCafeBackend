#!/usr/bin/env node
// Run from the server console. There is deliberately no HTTP route to grant ownership.
const bcrypt = require('bcryptjs');
const { choosePassword, passwordProblem } = require('./set-password');
const { clientFromEnv } = require('./migrate');

function address(input) {
  const email = String(input || '').trim().toLowerCase();
  if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Enter the owner email address.');
  }
  return email;
}

// Call with one connected pg client. A second run never rotates a password
// or replaces an existing owner. Promotion invalidates old tokens and links.
async function provisionOwner(db, input, password) {
  const email = address(input);
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  const hash = await bcrypt.hash(password, Math.max(10, Number(process.env.SALT_ROUNDS) || 10));
  await db.query('BEGIN');
  try {
    await db.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
    const { rows: owners } = await db.query('SELECT id, lower(email) AS email FROM users WHERE is_super_admin');
    if (owners.length && owners[0].email !== email) throw new Error('A Super Admin already exists. Nothing was changed.');
    if (owners.length) {
      await db.query('COMMIT');
      return { id: owners[0].id, action: 'already configured' };
    }
    const { rows: admins } = await db.query("SELECT id FROM roles WHERE role_type = 'Admin'");
    if (admins.length !== 1) throw new Error('Expected exactly one Admin role.');
    const { rows: matches } = await db.query('SELECT id FROM users WHERE lower(email) = $1', [email]);
    if (matches.length > 1) throw new Error('Several accounts have this email. Resolve the duplicate first.');
    const args = [admins[0].id, hash, email];
    let result;
    if (matches.length) {
      result = await db.query(
        `UPDATE users SET role_id = $1, password = $2, shop_id = NULL, is_super_admin = true,
                          token_version = token_version + 1, updated_at = NOW()
          WHERE lower(email) = $3 RETURNING id`, args);
    } else {
      // Keep the login unambiguous if another user chose the owner's email as their username.
      const { rowCount } = await db.query('SELECT id FROM users WHERE lower(user_name) = $1', [email]);
      if (rowCount) throw new Error('This email is already a username on a different account.');
      result = await db.query(
        `INSERT INTO users (role_id, password, email, user_name, shop_id, is_super_admin, created_at)
         VALUES ($1, $2, $3, 'Platform Owner', NULL, true, NOW()) RETURNING id`, args);
    }
    await db.query('COMMIT');
    return { id: result.rows[0].id, action: matches.length ? 'promoted' : 'created' };
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

async function main() {
  if (process.argv.length !== 3 || !process.stdin.isTTY) {
    throw new Error('Run npm run super-admin -- <owner-email> from a terminal. Enter the password at the hidden prompts.');
  }
  const email = address(process.argv[2]);
  const db = clientFromEnv();
  await db.connect();
  try {
    const { rows } = await db.query('SELECT is_super_admin FROM users WHERE lower(email) = $1 OR is_super_admin', [email]);
    if (rows.some(user => user.is_super_admin)) {
      const { rowCount } = await db.query('SELECT 1 FROM users WHERE lower(email) = $1 AND is_super_admin', [email]);
      if (!rowCount) throw new Error('A different Super Admin already exists. Nothing was changed.');
      console.log('Super Admin already configured. Password unchanged.');
      return;
    }
    console.log(`Database ${db.database} on ${db.host}`);
    console.log(rows.length ? `Promote ${email} and replace its password. Existing sessions will end.`
      : `Create Super Admin for ${email} with access to every shop.`);
    const result = await provisionOwner(db, email, await choosePassword());
    console.log(`Super Admin ${result.action}.`);
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error(err.code === '42703' ? 'Apply the POS and Super Admin migrations first.' : err.message);
    process.exitCode = 1;
  });
}

module.exports = { provisionOwner };
