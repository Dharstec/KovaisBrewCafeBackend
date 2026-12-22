const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, PASSWORD } = require('./helpers/testApp');
const { provisionOwner } = require('../scripts/super-admin');

const platform = '/api/platform/cafes';
let ctx, owner, admin2;
const login = login => ctx.api('POST', '/api/login', { token: null, body: { login, password: PASSWORD } });
const access = (id, active, token = owner, cafeId = 1) =>
  ctx.api('PATCH', platform + '/' + cafeId + '/shops/' + id, { token, shop: id, body: { is_active: active } });

before(async () => {
  ctx = await startTestApp();
  const db = await ctx.pool.connect();
  try { await provisionOwner(db, 'platform@test.local', PASSWORD); }
  finally { db.release(); }
  owner = (await login('platform@test.local')).body.data.accessToken;
  const add = await ctx.api('POST', '/api/create', { token: owner, shop: 2, body: {
    user_name: 'second', email: 'second@test.local', password: PASSWORD, role_id: 2, shop_id: 2
  } });
  assert.equal(add.status, 200);
  admin2 = (await login('second')).body.data;
});
after(async () => { await ctx?.stop(); });

test('only the owner controls access, using the exact café and outlet pair', async () => {
  for (const token of [ctx.tokens.cashier, ctx.tokens.manager, ctx.tokens.admin, admin2.accessToken]) {
    assert.equal((await access(1, false, token)).status, 403);
    assert.equal((await ctx.api('PUT', '/api/shops/1', { token, body: { name: 'Wrong', is_active: false } })).status, 403);
  }
  assert.equal((await access(1, false, null)).status, 401);
  assert.equal((await access(1, false, owner, 42)).status, 404);
  assert.equal((await access(42, false)).status, 404);
  for (const body of [{}, { is_active: 'false' }, { is_active: false, cafe_id: 2 }]) {
    assert.equal((await ctx.api('PATCH', platform + '/1/shops/1', { token: owner, body })).status, 400);
  }
  assert.equal((await ctx.api('PUT', '/api/shops/1', { token: owner, body: { name: 'Wrong', is_active: false } })).status, 400);
  assert.equal((await ctx.api('GET', '/api/shops/current')).body.data.name, 'Test Cafe');
});

test('a shop admin cannot create reset links for another outlet or any other admin', async () => {
  const link = (token, id) => ctx.api('POST', '/api/users/' + id + '/reset-link', { token });
  assert.equal((await link(ctx.tokens.admin, 4)).status, 404);
  assert.equal((await link(admin2.accessToken, 2)).status, 404);
  assert.equal((await link(ctx.tokens.admin, admin2.user_data.id)).status, 404);
  assert.equal((await link(admin2.accessToken, 4)).status, 201);
  assert.equal((await link(owner, admin2.user_data.id)).status, 201);
});

test('disabling one outlet ends its sessions, keeps its bills and leaves others working', async () => {
  const reset = await ctx.api('POST', '/api/users/2/reset-link', { as: 'admin' });
  assert.equal(reset.status, 201);
  const replies = await Promise.all([access(1, false), access(1, false)]);
  for (const result of replies) {
    assert.equal(result.status, 200);
    assert.equal(result.body.data.is_active, false);
  }
  for (const as of ['admin', 'cashier', 'manager']) {
    assert.equal((await ctx.api('GET', '/api/pending', { as })).status, 401);
  }
  for (const name of ['owner', 'cashier', 'manager']) assert.equal((await login(name)).body.code, 'SHOP_INACTIVE');
  const stale = await ctx.api('POST', '/api/password/reset/check', { token: null, body: { token: reset.body.data.token } });
  assert.equal(stale.status, 410);
  assert.equal((await ctx.api('GET', '/api/pending', { token: admin2.accessToken })).status, 200);
  assert.equal((await ctx.api('GET', '/api/pending', { as: 'cashier2' })).status, 200);
  assert.equal((await ctx.api('GET', '/api/pending', { token: owner, shop: 1 })).status, 403);
  const shops = await ctx.api('GET', '/api/shops', { token: owner, shop: 1 });
  assert.deepEqual(shops.body.data.map(o => o.id), [2]);
  const cafes = await ctx.api('GET', platform, { token: owner, shop: 1 });
  assert.deepEqual(cafes.body.data[0].shops.map(o => o.is_active), [false, true]);
  const bills = await ctx.pool.query(
    "SELECT id, grand_total::float8 AS total FROM bills WHERE shop_id = 1 AND status = 'COMPLETED'");
  assert.deepEqual(bills.rows, [{ id: 1, total: 140 }]);
});

test('the owner can recover after disabling the last outlet and old tokens never revive', async () => {
  assert.equal((await access(2, false)).status, 200);
  const fresh = await login('platform@test.local');
  assert.equal(fresh.status, 200);
  const token = fresh.body.data.accessToken;
  assert.equal(fresh.body.data.user_data.default_shop_id, null);
  assert.equal((await ctx.api('GET', platform, { token })).status, 200);
  assert.deepEqual((await ctx.api('GET', '/api/shops', { token })).body.data, []);
  assert.equal((await ctx.api('GET', '/api/pending', { token })).status, 403);
  assert.equal((await access(1, true, token)).body.data.is_active, true);
  assert.equal((await access(2, true, token)).body.data.is_active, true);
  assert.equal((await ctx.api('GET', '/api/shops', { as: 'admin' })).status, 401);
  assert.equal((await ctx.api('GET', '/api/shops', { as: 'cashier' })).status, 401);
  assert.equal((await ctx.api('GET', '/api/shops', { token: admin2.accessToken })).status, 401);
  const restored = await login('owner');
  assert.equal(restored.status, 200);
  assert.equal((await ctx.api('GET', '/api/bills/1', { token: restored.body.data.accessToken })).status, 200);
  assert.deepEqual((await ctx.pool.query('SELECT action, details FROM platform_audit ORDER BY id')).rows.map(
    row => [row.action, row.details.shop_id]), [
    ['SHOP_DISABLED', 1], ['SHOP_DISABLED', 2], ['SHOP_ENABLED', 1], ['SHOP_ENABLED', 2]
  ]);
});
