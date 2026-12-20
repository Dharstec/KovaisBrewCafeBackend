/* npm run set-password: the hidden password line and the database update. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('./helpers/testApp');
const { createHiddenLine, passwordProblem, findUser, setPassword } = require('../scripts/set-password');

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx.stop(); });

test('hidden line: Ctrl+U, Backspace and arrow keys edit it; Enter finishes', () => {
  const line = createHiddenLine();
  assert.deepEqual(line.feed('wrong'), {});
  line.feed('\u0015');              // Ctrl+U clears
  line.feed('secreX\u007f');        // Backspace
  line.feed('t\u001b[D\u001bOA');   // arrow keys (CSI and SS3) are ignored
  line.feed('\u001b[1;');           // an escape sequence split across two reads
  line.feed('5C-Ω😀x\b');           // Ctrl+H deletes too
  assert.deepEqual(line.feed('\r'), { done: true });
  assert.equal(line.value, 'secret-Ω😀');
});

test('hidden line: Ctrl+C and Ctrl+D cancel; Enter after a lone Esc still finishes', () => {
  assert.deepEqual(createHiddenLine().feed('abc\u0003'), { cancelled: true });
  assert.deepEqual(createHiddenLine().feed('\u0004'), { cancelled: true });

  const line = createHiddenLine();
  line.feed('a😀\u007f');           // Backspace removes the whole emoji
  assert.equal(line.value, 'a');
  line.feed('\u001b');
  assert.deepEqual(line.feed('\r'), { done: true });
  assert.equal(line.value, 'a');
});

test('password length rule matches the API: 8 to 72 characters', () => {
  assert.match(passwordProblem('short'), /at least 8/);
  assert.match(passwordProblem('x'.repeat(73)), /at most 72/);
  assert.equal(passwordProblem('Passw0rd'), null);
  assert.equal(passwordProblem('x'.repeat(72)), null);
});

test('finds the user by email or username, in any case', async () => {
  assert.equal((await findUser(ctx.pool, 'OWNER@Test.Local')).user_name, 'owner');
  const byName = await findUser(ctx.pool, 'Owner');
  assert.equal(byName.email, 'owner@test.local');
  assert.equal(byName.role_type, 'Admin');
  assert.equal(await findUser(ctx.pool, 'nobody@test.local'), null);
});

test('a name that matches two users is refused', async () => {
  const { rows } = await ctx.pool.query(
    `INSERT INTO users (shop_id, role_id, user_name, email, password)
     VALUES (1, 1, 'cashier@test.local', 'other@test.local', 'x') RETURNING id`);
  try {
    await assert.rejects(findUser(ctx.pool, 'cashier@test.local'), /Several users match/);
  } finally {
    await ctx.pool.query('DELETE FROM users WHERE id = $1', [rows[0].id]);
  }
});

test('sets the password, signs the old session out, and the new password signs in', async () => {
  const first = await ctx.api('POST', '/api/login', { token: null, body: { login: 'owner', password: ctx.PASSWORD } });
  assert.equal(first.status, 200);
  const oldToken = first.body.data.accessToken;
  assert.equal((await ctx.api('GET', '/api/users', { token: oldToken })).status, 200);

  const user = await findUser(ctx.pool, 'owner@test.local');
  assert.equal(await setPassword(ctx.pool, user.id, 'Brand-new-Pass1'), true);
  // The API caches users for 30 s; on a server the script runs in another process.
  require('../middleware/auth').forgetUser(user.id);

  assert.equal((await ctx.api('GET', '/api/users', { token: oldToken })).status, 401);
  const oldPassword = await ctx.api('POST', '/api/login', { token: null, body: { login: 'owner', password: ctx.PASSWORD } });
  assert.equal(oldPassword.status, 401);
  const newPassword = await ctx.api('POST', '/api/login', { token: null, body: { login: 'OWNER@test.local', password: 'Brand-new-Pass1' } });
  assert.equal(newPassword.status, 200);
});

test('does not report success for a user that no longer exists', async () => {
  await assert.rejects(setPassword(ctx.pool, 999999, 'Whatever-123'), /not found/);
});
