/* Sign-in (username or email + password, no OTP), session revocation
   and role guards. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('./helpers/testApp');

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx.stop(); });

test('admin signs in with username and password, no OTP step', async () => {
  const r = await ctx.api('POST', '/api/login', { token: null, body: { login: 'owner', password: ctx.PASSWORD } });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'success');
  assert.equal(r.body.data.user_data.role_type, 'Admin');
  assert.equal(r.body.data.user_data.password, undefined, 'hash must never leave the server');
  assert.ok(r.body.data.accessToken);

  const me = await ctx.api('GET', '/api/users', { token: r.body.data.accessToken });
  assert.equal(me.status, 200);
});

test('email works as the login too, case-insensitive; old {email} payload still accepted', async () => {
  const a = await ctx.api('POST', '/api/login', { token: null, body: { login: 'CASHIER@test.local', password: ctx.PASSWORD } });
  assert.equal(a.status, 200);
  const b = await ctx.api('POST', '/api/login', { token: null, body: { email: 'cashier@test.local', password: ctx.PASSWORD } });
  assert.equal(b.status, 200);
  assert.equal(b.body.data.user_data.role_type, 'User');
});

test('wrong password and unknown user get the same answer', async () => {
  const wrong = await ctx.api('POST', '/api/login', { token: null, body: { login: 'owner', password: 'nope-nope' } });
  const unknown = await ctx.api('POST', '/api/login', { token: null, body: { login: 'ghost', password: 'nope-nope' } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.message, unknown.body.message);
});

test('changing a password signs the user out of their other sessions', async () => {
  const made = await ctx.api('POST', '/api/create', {
    as: 'admin', body: { user_name: 'rotator', email: 'rotator@test.local', password: ctx.PASSWORD, role_id: 3, shop_id: 1 } });
  assert.equal(made.status, 200);
  const login = await ctx.api('POST', '/api/login', { token: null, body: { login: 'rotator', password: ctx.PASSWORD } });
  const oldToken = login.body.data.accessToken;

  const weak = await ctx.api('POST', '/api/me/password', { token: oldToken, body: { current_password: ctx.PASSWORD, new_password: 'short' } });
  assert.equal(weak.status, 400);

  const changed = await ctx.api('POST', '/api/me/password', {
    token: oldToken, body: { current_password: ctx.PASSWORD, new_password: 'N3w-Passw0rd' } });
  assert.equal(changed.status, 200);
  const newToken = changed.body.accessToken;

  assert.equal((await ctx.api('GET', '/api/pending', { token: oldToken })).status, 401);
  assert.equal((await ctx.api('GET', '/api/pending', { token: newToken })).status, 200);

  const relogin = await ctx.api('POST', '/api/login', { token: null, body: { login: 'rotator', password: 'N3w-Passw0rd' } });
  assert.equal(relogin.status, 200);
});

test('a deleted user is locked out immediately', async () => {
  const created = await ctx.api('POST', '/api/create', {
    as: 'admin', body: { user_name: 'temp', email: 'temp@test.local', password: 'Temp-Passw0rd', role_id: 1, shop_id: 1 } });
  assert.equal(created.status, 200);
  const login = await ctx.api('POST', '/api/login', { token: null, body: { login: 'temp', password: 'Temp-Passw0rd' } });
  const token = login.body.data.accessToken;
  assert.equal((await ctx.api('GET', '/api/pending', { token })).status, 200);

  const users = await ctx.api('GET', '/api/users', { as: 'admin' });
  const temp = users.body.data.find(u => u.user_name === 'temp');
  assert.equal((await ctx.api('DELETE', `/api/users/${temp.id}`, { as: 'admin' })).status, 200);
  assert.equal((await ctx.api('GET', '/api/pending', { token })).status, 401);
});

test('creating a user only stores whitelisted fields', async () => {
  const r = await ctx.api('POST', '/api/create', {
    as: 'admin',
    body: { user_name: 'sneaky', email: 'sneaky@test.local', password: 'Sneaky-Passw0rd', role_id: 1, shop_id: 1,
            token_version: 99, id: 999, created_at: '2000-01-01' } });
  assert.equal(r.status, 200);
  const { rows } = await ctx.pool.query(`SELECT id, token_version FROM users WHERE user_name = 'sneaky'`);
  assert.notEqual(rows[0].id, 999);
  assert.equal(rows[0].token_version, 0);

  const dup = await ctx.api('POST', '/api/create', {
    as: 'admin', body: { user_name: 'SNEAKY', email: 'other@test.local', password: 'Sneaky-Passw0rd', role_id: 1 } });
  assert.equal(dup.status, 409);
});

test('role guards are enforced by the API, not only the UI', async () => {
  const product = { name: 'Hack', category_id: 1, price: 1 };
  assert.equal((await ctx.api('POST', '/api/products', { as: 'cashier', body: product })).status, 403);
  assert.equal((await ctx.api('POST', '/api/products', { as: 'manager', body: product })).status, 201);
  assert.equal((await ctx.api('GET', '/api/reports/sales', { as: 'cashier' })).status, 403);
  assert.equal((await ctx.api('POST', '/api/coupons', { as: 'cashier', body: { code: 'FREE', discount_type: 'PERCENT', discount_value: 100 } })).status, 403);
  assert.equal((await ctx.api('PUT', '/api/shops/1', { as: 'cashier', body: { phone: '123456' } })).status, 403);
});

test('outlet staff and admins cannot select another outlet, even in the same café', async () => {
  for (const as of ['cashier', 'manager', 'admin']) {
    const r = await ctx.api('GET', '/api/products_billing', { as, shop: 2 });
    assert.equal(r.status, 403);
    const own = await ctx.api('GET', '/api/products_billing', { as, shop: 1 });
    assert.ok(own.body.every(p => p.name !== 'Brownie'));
  }
});

test('requests without a token are refused; unknown routes answer JSON 404', async () => {
  assert.equal((await ctx.api('GET', '/api/pending', { token: null })).status, 401);
  const nf = await ctx.api('GET', '/api/stock/alerts');
  assert.equal(nf.status, 404);
  assert.equal(nf.body.code, 'NOT_FOUND');
});
