/* Password reset links: "Forgot password?" by e-mail, and links an admin
   makes to share. No real e-mail is ever sent: the mailer is replaced. */

// Before anything reads .env: a fake mail account and a dead SMTP address,
// so even a missed stub could not reach a real mail server.
process.env.EMAIL_USER        = 'pos@test.local';
process.env.EMAIL_PASS        = 'not-a-real-password';
process.env.EMAIL_HOST        = '127.0.0.1';
process.env.EMAIL_PORT        = '9';
process.env.APP_URL           = 'https://pos.test/';
process.env.FORGOT_RATE_LIMIT = '100';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('./helpers/testApp');

let ctx;
const outbox = [];
const LINK_RX = /https:\/\/pos\.test\/reset-password\?token=([A-Za-z0-9_-]{43})/;

before(async () => {
  ctx = await startTestApp();
  const mailer = require('../services/mailer');
  mailer.send = async (message) => { outbox.push(message); };
});
after(async () => { await ctx.stop(); });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function nextMail(count) {
  for (let i = 0; i < 150 && outbox.length < count; i++) await sleep(20);
  return outbox[count - 1];
}
const post = (url, body, opts = {}) => ctx.api('POST', url, { token: null, body, ...opts });

test('unknown account: the same answer, and nothing is sent', async () => {
  const r = await post('/api/password/forgot', { login: 'nobody@test.local' });
  assert.equal(r.status, 200);
  assert.match(r.body.message, /If that account has an email address/);
  await sleep(300);
  assert.equal(outbox.length, 0);

  const empty = await post('/api/password/forgot', { login: '  ' });
  assert.equal(empty.status, 400);
});

test('e-mailed link: opens, sets the password once, and signs old sessions out', async () => {
  const first = await post('/api/login', { login: 'cashier', password: ctx.PASSWORD });
  const oldToken = first.body.data.accessToken;
  assert.equal((await ctx.api('GET', '/api/pending', { token: oldToken })).status, 200);

  const r = await post('/api/password/forgot', { login: 'CASHIER@test.local' });
  assert.equal(r.status, 200);
  const mail = await nextMail(1);
  assert.ok(mail, 'a reset e-mail was sent');
  assert.equal(mail.to, 'cashier@test.local');
  assert.match(mail.subject, /Reset your/);
  const token = mail.text.match(LINK_RX)[1];
  assert.ok(mail.html.includes(`https://pos.test/reset-password?token=${token}`));

  const check = await post('/api/password/reset/check', { token });
  assert.equal(check.status, 200);
  assert.equal(check.body.data.user_name, 'cashier');

  const weak = await post('/api/password/reset', { token, password: 'short' });
  assert.equal(weak.status, 400);
  assert.equal(weak.body.code, 'WEAK_PASSWORD');
  assert.equal((await post('/api/password/reset/check', { token })).status, 200, 'a weak try does not use up the link');

  const done = await post('/api/password/reset', { token, password: 'Fresh-Passw0rd' });
  assert.equal(done.status, 200);
  assert.equal(done.body.data.user_name, 'cashier');

  assert.equal((await ctx.api('GET', '/api/pending', { token: oldToken })).status, 401);
  assert.equal((await post('/api/login', { login: 'cashier', password: ctx.PASSWORD })).status, 401);
  assert.equal((await post('/api/login', { login: 'cashier', password: 'Fresh-Passw0rd' })).status, 200);

  const again = await post('/api/password/reset', { token, password: 'Another-Passw0rd' });
  assert.equal(again.status, 410);
  assert.equal(again.body.code, 'RESET_LINK_USED');
  assert.equal((await post('/api/password/reset/check', { token })).body.code, 'RESET_LINK_USED');
});

test('only a hash of the token is stored', async () => {
  const token = outbox[0].text.match(LINK_RX)[1];
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const { rows } = await ctx.pool.query('SELECT * FROM password_resets WHERE token_hash = $1', [hash]);
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.equal(rows[0].created_by, null);
});

test('by username; one e-mail a minute; a newer link replaces the older one', async () => {
  const before = outbox.length;
  assert.equal((await post('/api/password/forgot', { login: 'manager' })).status, 200);
  const mail = await nextMail(before + 1);
  assert.equal(mail.to, 'manager@test.local');
  const emailed = mail.text.match(LINK_RX)[1];

  assert.equal((await post('/api/password/forgot', { login: 'manager' })).status, 200);
  await sleep(300);
  assert.equal(outbox.length, before + 1, 'no second e-mail within a minute');

  const made = await ctx.api('POST', '/api/users/3/reset-link', { as: 'admin' });
  assert.equal(made.status, 201);
  assert.equal((await post('/api/password/reset/check', { token: emailed })).body.code, 'RESET_LINK_REPLACED');
  assert.equal((await post('/api/password/reset/check', { token: made.body.data.token })).status, 200);
});

test('admin link: admins only, valid for 24 hours, works once', async () => {
  // (the cashier's own session ended when their password was reset above)
  assert.equal((await ctx.api('POST', '/api/users/4/reset-link', { as: 'manager' })).status, 403);
  assert.equal((await ctx.api('POST', '/api/users/4/reset-link', { token: null })).status, 401);
  assert.equal((await ctx.api('POST', '/api/users/999999/reset-link', { as: 'admin' })).status, 404);

  assert.equal((await ctx.api('POST', '/api/users/4/reset-link', { as: 'admin' })).status, 404);
  assert.equal((await ctx.api('POST', '/api/users/1/reset-link', { as: 'admin' })).status, 404);
  await ctx.pool.query('UPDATE users SET is_super_admin = true, shop_id = NULL WHERE id = 1');
  const made = await ctx.api('POST', '/api/users/4/reset-link', { as: 'admin' });
  await ctx.pool.query('UPDATE users SET is_super_admin = false, shop_id = 1 WHERE id = 1');
  assert.equal(made.status, 201);
  const { token, expires_at, user_name } = made.body.data;
  assert.equal(user_name, 'cashier2');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const hours = (new Date(expires_at) - Date.now()) / 3600e3;
  assert.ok(hours > 23.9 && hours <= 24, `valid for 24 hours, got ${hours}`);

  const { rows } = await ctx.pool.query(
    'SELECT created_by FROM password_resets WHERE token_hash = $1',
    [crypto.createHash('sha256').update(token).digest('hex')]);
  assert.equal(rows[0].created_by, 1, 'records which admin made it');

  assert.equal((await post('/api/password/reset', { token, password: 'Shop2-Passw0rd' })).status, 200);
  assert.equal((await post('/api/login', { login: 'cashier2', password: 'Shop2-Passw0rd' })).status, 200);
  assert.equal((await post('/api/password/reset', { token, password: 'Shop2-Passw0rd!' })).body.code, 'RESET_LINK_USED');
});

test('changing the password another way ends outstanding links', async () => {
  const made = await ctx.api('POST', '/api/users/3/reset-link', { as: 'admin' });
  const { token } = made.body.data;
  assert.equal((await post('/api/password/reset/check', { token })).status, 200);

  const changed = await ctx.api('PUT', '/api/users/3', { as: 'admin', body: { password: 'Set-By-Admin-1' } });
  assert.equal(changed.status, 200);
  const r = await post('/api/password/reset', { token, password: 'Too-Late-Passw0rd' });
  assert.equal(r.status, 410);
  assert.equal(r.body.code, 'RESET_LINK_STALE');
  assert.equal((await post('/api/login', { login: 'manager', password: 'Set-By-Admin-1' })).status, 200);
});

test('expired, cut-off and made-up links are refused', async () => {
  const made = await ctx.api('POST', '/api/users/3/reset-link', { as: 'admin' });
  const token = made.body.data.token;
  await ctx.pool.query(
    `UPDATE password_resets SET expires_at = NOW() - interval '1 minute' WHERE token_hash = $1`,
    [crypto.createHash('sha256').update(token).digest('hex')]);
  const expired = await post('/api/password/reset', { token, password: 'Late-Passw0rd' });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.code, 'RESET_LINK_EXPIRED');

  for (const bad of [token.slice(0, 30), crypto.randomBytes(32).toString('base64url'), undefined, 42]) {
    const r = await post('/api/password/reset/check', { token: bad });
    assert.equal(r.status, 410);
    assert.equal(r.body.code, 'RESET_LINK_INVALID');
  }
  assert.equal((await post('/api/login', { login: 'manager', password: 'Late-Passw0rd' })).status, 401);
  assert.equal((await post('/api/login', { login: 'manager', password: 'Set-By-Admin-1' })).status, 200);
});

test('without APP_URL or mail settings, e-mail reset says so', async () => {
  const saved = process.env.APP_URL;
  delete process.env.APP_URL;
  try {
    const r = await post('/api/password/forgot', { login: 'owner' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'EMAIL_RESET_OFF');
  } finally {
    process.env.APP_URL = saved;
  }
  const savedPass = process.env.EMAIL_PASS;
  delete process.env.EMAIL_PASS;
  try {
    assert.equal((await post('/api/password/forgot', { login: 'owner' })).status, 503);
  } finally {
    process.env.EMAIL_PASS = savedPass;
  }
});
