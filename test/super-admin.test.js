const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('./helpers/testApp');
const { provisionOwner } = require('../scripts/super-admin');

let ctx;
const email = 'cafe-owner@test.local';
const login = (name, password = ctx.PASSWORD) =>
  ctx.api('POST', '/api/login', { token: null, body: { login: name, password } });

async function provision(name, password = ctx.PASSWORD) {
  const client = await ctx.pool.connect();
  try { return await provisionOwner(client, name, password); }
  finally { client.release(); }
}

before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx.stop(); });

test('create one owner for outlet management without resetting the password on repeat', async () => {
  const { id, action } = await provision(email);
  assert.equal(action, 'created');
  assert.equal((await provision(email.toUpperCase(), 'never-used')).action, 'already configured');
  await assert.rejects(provision('cashier@test.local'), /already exists/);
  const { body, status } = await login(email);
  assert.equal(status, 200);
  const { user_data: user, accessToken: token } = body.data;
  assert.equal(user.is_super_admin, true);
  assert.equal(user.role_type, 'Admin');
  assert.equal(user.shop_id, null);
  assert.equal(user.default_shop_id, null);
  assert.deepEqual(user.menu, { side_menu: {} });
  assert.equal(user.password, undefined);
  const users = await ctx.api('GET', '/api/users', { token });
  assert.equal(users.status, 200);
  assert.deepEqual(users.body.data.filter(u => u.is_super_admin).map(u => u.id), [id]);
  assert.ok(users.body.data.every(u => !u.password));
  for (const shop of [1, 2]) {
    const current = await ctx.api('GET', '/api/shops/current', { token, shop });
    assert.equal(current.body.data.id, shop);
    const edit = await ctx.api('PUT', '/api/shops/' + shop, { token, shop, body: { receipt_footer: 'Come again' } });
    assert.equal(edit.status, 200);
  }
});

test('Super Admin can manage outlets and users but cannot read or operate the POS', async () => {
  const token = (await login(email)).body.data.accessToken;
  const operations = [
    ['GET', '/pending'], ['GET', '/completed'], ['GET', '/bills/1'],
    ['GET', '/dashboard/overview'], ['GET', '/dashboard/summary'],
    ['GET', '/products'], ['GET', '/products_billing'], ['GET', '/products/1/addons'],
    ['GET', '/category'], ['GET', '/category_billing'], ['GET', '/coupons'],
    ['GET', '/reports/sales'], ['GET', '/day-close'], ['GET', '/shop_spend'],
    ['POST', '/bills/checkout'], ['POST', '/bills/1/print'], ['POST', '/day-close'],
    ['PATCH', '/products/1/availability'], ['PUT', '/bills/completed/1'], ['DELETE', '/bills/completed/1']
  ];
  for (const shop of [undefined, 1, 2]) {
    for (const path of ['/platform/cafes', '/shops', '/shops/current', '/users', '/roles']) {
      const result = await ctx.api('GET', '/api' + path, { token, shop });
      assert.equal(result.status, 200, path);
    }
    for (const [method, path] of operations) {
      const result = await ctx.api(method, '/api' + path, { token, shop });
      const label = method + ' ' + path + ' outlet ' + shop;
      assert.equal(result.status, 403, label);
      assert.equal(result.body.code, 'PLATFORM_ONLY', label);
    }
  }
  for (const as of ['admin', 'manager', 'cashier']) {
    assert.equal((await ctx.api('GET', '/api/pending', { as })).status, 200);
  }
});

test('owner account and flag are protected against regular account management', async () => {
  const { user_data, accessToken } = (await login(email)).body.data;
  const path = '/api/users/' + user_data.id;
  for (const [method, url, body] of [
    ['PUT', path, { email: 'changed@test.local', role_id: 1, password: ctx.PASSWORD }],
    ['POST', path + '/reset-link'], ['DELETE', path],
    ['PUT', '/api/users/1', { is_super_admin: true }],
    ['POST', '/api/create', { is_super_admin: true, email: 'other@test.local', user_name: 'other', role_id: 2, password: ctx.PASSWORD }],
    ['POST', '/api/roles', { role_type: '  SUPER - admin ' }]
  ]) {
    assert.equal((await ctx.api(method, url, { as: 'admin', body })).status, 403, method + ' ' + url);
  }
  assert.equal((await ctx.api('POST', path + '/revoke-sessions', { token: accessToken })).status, 403);
  const own = await ctx.api('POST', '/api/me/password', {
    token: accessToken, body: { current_password: ctx.PASSWORD, new_password: 'replacement-pass' }
  });
  assert.equal(own.status, 200);
  assert.equal((await login(email, 'replacement-pass')).body.data.user_data.is_super_admin, true);
});

test('only the owner can revoke staff or admin sessions and staff can sign back in', async () => {
  const token = (await login(email, 'replacement-pass')).body.data.accessToken;
  for (const as of ['admin', 'cashier', 'manager']) {
    const blocked = await ctx.api('POST', '/api/users/2/revoke-sessions', { as, body: { is_super_admin: true } });
    assert.equal(blocked.status, 403);
  }
  for (const [id, name, as] of [[2, 'cashier', 'cashier'], [1, 'owner', 'admin']]) {
    assert.equal((await ctx.api('GET', '/api/shops', { as })).status, 200);
    assert.equal((await ctx.api('POST', '/api/users/' + id + '/revoke-sessions', { token })).status, 200);
    assert.equal((await ctx.api('GET', '/api/shops', { as })).status, 401);
    assert.equal((await login(name)).status, 200);
  }
});

test('promotion preserves the account and expires old sessions and admin reset links', async () => {
  // Fresh ownership state in this disposable fixture.
  await ctx.pool.query('DELETE FROM users WHERE is_super_admin');
  await ctx.pool.query('UPDATE users SET shop_id = 2 WHERE id = 1');
  const token = (await login('owner')).body.data.accessToken;
  const reset = await ctx.api('POST', '/api/users/4/reset-link', { token });
  assert.equal(reset.status, 201);
  assert.deepEqual(await provision('CASHIER2@test.local', 'new-owner-pass'), { id: 4, action: 'promoted' });
  assert.equal((await ctx.api('GET', '/api/users', { as: 'cashier2' })).status, 401);
  const stale = await ctx.api('POST', '/api/password/reset', {
    token: null, body: { token: reset.body.data.token, password: 'old-admin-pass' }
  });
  assert.equal(stale.status, 410);
  assert.equal((await login('cashier2')).status, 401);
  const owner = await login('cashier2', 'new-owner-pass');
  assert.equal(owner.body.data.user_data.is_super_admin, true);
  assert.equal(owner.body.data.user_data.shop_id, null);
});
