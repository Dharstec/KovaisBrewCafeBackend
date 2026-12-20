#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────
   Set (or reset) a user's password from the server's shell.

     npm run set-password -- <username-or-email>

   Asks for the new password twice without showing it, so it never lands
   on screen or in shell history. Useful the first time admins sign in
   with a password (they used e-mail OTP before), or when anyone forgets
   theirs. Once the 2026-12-20 migrations have run, the user's other
   sessions also end, within 30 seconds (the API caches users that long).

   While typing: Backspace deletes, Ctrl+U clears, Ctrl+C cancels.
   ───────────────────────────────────────────────────────────────────── */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const bcrypt     = require('bcryptjs');
const { Client } = require('pg');

const MIN_PASSWORD = 8;   // same rule as the API (controllers/users.js)
const MAX_PASSWORD = 72;  // bcrypt ignores anything longer
const TRIES        = 3;
const CANCELLED    = 'Cancelled. The password was not changed.';

const usersTable = () => process.env.TABLE_USERS || 'users';
const rolesTable = () => process.env.TABLE_ROLES || 'roles';

/* A line typed without echo. feed() takes raw terminal input and returns
   { done: true } on Enter, { cancelled: true } on Ctrl+C or Ctrl+D, else {}.
   Arrow keys and other escape sequences are ignored, even when a read
   splits them. */
function createHiddenLine() {
  let chars  = [];
  let escape = 0; // 0: none, 1: just read ESC, 2: inside ESC [ … or ESC O …
  return {
    get value() { return chars.join(''); },
    feed(text) {
      for (const ch of text) {
        if (ch === '\u001b') { escape = 1; continue; }
        if (escape && ch < ' ') escape = 0; // a control key ends a broken sequence and still counts
        if (escape === 1) { escape = ch === '[' || ch === 'O' ? 2 : 0; continue; }
        if (escape === 2) { if (ch >= '@' && ch <= '~') escape = 0; continue; }
        switch (ch) {
          case '\r': case '\n':         return { done: true };
          case '\u0003': case '\u0004': return { cancelled: true };
          case '\u007f': case '\b':     chars.pop(); break;   // Backspace
          case '\u0015':                chars = []; break;    // Ctrl+U
          default:                      if (ch >= ' ') chars.push(ch);
        }
      }
      return {};
    }
  };
}

/* Reads one line without echo. choosePassword() has put the terminal in
   raw mode already, so nothing typed is shown, even between prompts. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const line  = createHiddenLine();
    const finish = (err) => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.pause();
      process.stdout.write('\n');
      if (err) reject(err); else resolve(line.value);
    };
    const onData = (text) => {
      const r = line.feed(text);
      if (r.cancelled) finish(new Error(CANCELLED));
      else if (r.done) finish();
    };
    const onEnd = () => finish(new Error(CANCELLED));

    process.stdout.write(question);
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.resume();
  });
}

function passwordProblem(password) {
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters.`;
  return null;
}

async function choosePassword() {
  const stdin = process.stdin;
  stdin.setEncoding('utf8');
  stdin.setRawMode(true); // echo off before the first prompt appears
  try {
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const password = await askHidden('New password: ');
      const problem  = passwordProblem(password);
      if (problem) {
        console.log(`${problem} Try again.`);
        continue;
      }
      if (await askHidden('Repeat password: ') === password) return password;
      console.log('The two entries do not match. Try again.');
    }
    throw new Error(`No password set after ${TRIES} tries. Nothing was changed.`);
  } finally {
    stdin.setRawMode(false);
  }
}

/* The user whose email or username is `identifier`, case-insensitive. */
async function findUser(db, identifier) {
  const { rows } = await db.query(
    `SELECT u.id, u.user_name, u.email, r.role_type
       FROM ${usersTable()} u
       LEFT JOIN ${rolesTable()} r ON r.id = u.role_id
      WHERE LOWER(u.email) = LOWER($1) OR LOWER(u.user_name) = LOWER($1)`,
    [identifier]
  );
  if (rows.length > 1) throw new Error('Several users match; use the email address instead');
  return rows[0] || null;
}

/* Works before and after the 2026-12-20 migrations: token_version (which
   signs out the user's other sessions) is bumped only once it exists.
   Returns whether those sessions were signed out. */
async function setPassword(db, userId, password) {
  const hash = await bcrypt.hash(password, parseInt(process.env.SALT_ROUNDS, 10) || 10);
  const { fields } = await db.query(`SELECT * FROM ${usersTable()} LIMIT 0`);
  const hasVersion = fields.some(f => f.name === 'token_version');
  const { rowCount } = await db.query(
    `UPDATE ${usersTable()}
        SET password = $2, updated_at = NOW()${hasVersion ? ', token_version = token_version + 1' : ''}
      WHERE id = $1`,
    [userId, hash]
  );
  if (rowCount !== 1) throw new Error('The user was not found any more. Nothing was changed.');
  return hasVersion;
}

async function main() {
  const identifier = (process.argv[2] || '').trim();
  if (!identifier) {
    console.error('Usage: npm run set-password -- <username-or-email>');
    process.exit(1);
  }
  if (!process.stdin.isTTY) {
    console.error('Run this in a terminal: it asks for the password without showing it. (When you pass the command on the ssh line itself, add -t.)');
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
    const where = `database ${client.database} on ${client.host}`;
    const user  = await findUser(client, identifier);
    if (!user) throw new Error(`No user with username or email "${identifier}" in ${where}`);
    console.log(`User: ${user.user_name} <${user.email}> (${user.role_type || 'no role'}), ${where}`);

    const signedOut = await setPassword(client, user.id, await choosePassword());
    console.log(`Password updated. Sign in as "${user.user_name}" or "${user.email}".`
      + (signedOut ? ' Their other sessions end within 30 seconds.' : ''));
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { createHiddenLine, passwordProblem, findUser, setPassword };
