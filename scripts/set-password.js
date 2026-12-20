#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────
   Set (or reset) a user's password from the server's shell.

     npm run set-password -- <username-or-email>

   Asks for the new password twice without echoing it, so it never lands
   in shell history. Useful the first time admins sign in with a password
   (they used e-mail OTP before), or when anyone forgets theirs.
   The user's other sessions are signed out.
   ───────────────────────────────────────────────────────────────────── */
const path     = require('path');
const readline = require('readline');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const bcrypt     = require('bcryptjs');
const { Client } = require('pg');

const MIN_PASSWORD = 8;

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => {
      if (!muted) rl.output.write(s);
      else if (s.includes('\n') || s.includes('\r')) rl.output.write('\n');
    };
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

async function main() {
  const identifier = (process.argv[2] || '').trim();
  if (!identifier) {
    console.error('Usage: npm run set-password -- <username-or-email>');
    process.exit(1);
  }

  const client = new Client({
    host:     process.env.POSTGRESQL_HOST,
    user:     process.env.POSTGRESQL_USER,
    database: process.env.POSTGRESQL_DATABASE,
    password: process.env.POSTGRESQL_PASSWORD,
    port:     parseInt(process.env.POSTGRESQL_PORT, 10) || 5432
  });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT u.id, u.user_name, u.email, r.role_type
         FROM ${process.env.TABLE_USERS || 'users'} u
         JOIN ${process.env.TABLE_ROLES || 'roles'} r ON r.id = u.role_id
        WHERE LOWER(u.email) = LOWER($1) OR LOWER(u.user_name) = LOWER($1)`,
      [identifier]
    );
    if (!rows.length) throw new Error(`No user with username or email "${identifier}"`);
    if (rows.length > 1) throw new Error('Several users match; use the email address instead');
    const user = rows[0];
    console.log(`User: ${user.user_name} <${user.email}> (${user.role_type}) on database ${client.database}`);

    const pw1 = await askHidden('New password: ');
    if (pw1.length < MIN_PASSWORD) throw new Error(`Password must be at least ${MIN_PASSWORD} characters`);
    if (pw1.length > 72) throw new Error('Password can be at most 72 characters');
    const pw2 = await askHidden('Repeat password: ');
    if (pw1 !== pw2) throw new Error('Passwords do not match');

    const hash = await bcrypt.hash(pw1, parseInt(process.env.SALT_ROUNDS, 10) || 10);
    const hasVersion = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = $1 AND column_name = 'token_version'`,
      [process.env.TABLE_USERS || 'users']
    );
    await client.query(
      `UPDATE ${process.env.TABLE_USERS || 'users'}
          SET password = $2, updated_at = NOW()
              ${hasVersion.rows.length ? ', token_version = token_version + 1' : ''}
        WHERE id = $1`,
      [user.id, hash]
    );
    console.log(`Password updated for ${user.user_name}. Their other sessions are signed out.`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
