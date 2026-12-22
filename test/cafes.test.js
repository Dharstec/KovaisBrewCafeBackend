const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, PASSWORD } = require('./helpers/testApp');

const platform = '/api/platform/cafes';
const signup = {
  name: 'River Cafe', admin_name: 'riverowner', admin_email: 'river@test.local',
  password: PASSWORD, plan: 'Monthly', expires_on: '2099-01-01'
};
let ctx, cafe, legacy, client, cashier;

const login = email => ctx.api('POST', '/api/login', {
  token: null, body: { login: email, password: PASSWORD }
});

async function signIn(email) {
  const r = await login(email);
  assert.equal(r.status, 200, r.body.message);
  assert.ok(r.body.data.accessToken);
  return r.body.data;
}

async function list(url, token) {
  const r = await ctx.api('GET', url, { token });
  assert.equal(r.status, 200, url);
  return r.body.data;
}

async function createStaff(token, name, role_id, shop_id) {
  const email = name + '@test.local';
  const r = await ctx.api('POST', '/api/create', {
    token, body: { user_name: name, email, password: PASSWORD, role_id, shop_id }
  });
  assert.equal(r.status, 200, r.body.message);
  return signIn(email);
}

before(async () => {
  ctx = await startTestApp();
  await ctx.pool.query('UPDATE users SET is_super_admin = true, shop_id = NULL WHERE id = 1');
  const created = await ctx.api('POST', platform, { as: 'admin', body: signup });
  assert.equal(created.status, 201, created.body.message);
  cafe = created.body.data;
  // Keep an ordinary admin in café 1 to check isolation in both directions.
  legacy = (await createStaff(ctx.tokens.admin, 'legacyadmin', 2)).accessToken;
  client = await signIn(signup.admin_email);
  cashier = await createStaff(client.accessToken, 'rivercashier', 1, cafe.shop_id);
});
after(async () => { await ctx?.stop(); });

test('only the Super Admin can list, provision and change café subscriptions', async () => {
  const cafes = await list(platform, ctx.tokens.admin);
  const original = cafes.find(c => c.id === 1);
  assert.deepEqual(original.shops.map(s => s.id), [1, 2]);
  for (const row of cafes) {
    for (const field of ['bill_count', 'sales', 'last_sale_at']) {
      assert.equal(Object.hasOwn(row, field), false, field + ' should stay inside the outlet');
    }
  }
  const created = cafes.find(c => c.id === cafe.id);
  assert.equal(created.name, signup.name);
  assert.equal(created.plan, signup.plan);
  assert.equal(created.admin_email, signup.admin_email);
  assert.equal(created.user_count, 2);
  assert.equal(created.password, undefined);
  assert.equal((await ctx.api('GET', platform, { token: null })).status, 401);
  for (const token of [legacy, client.accessToken, ctx.tokens.manager, ctx.tokens.cashier]) {
    for (const [method, url, body] of [
      ['GET', platform],
      ['POST', platform, { ...signup, name: 'Other Cafe', admin_name: 'other', admin_email: 'other@test.local' }],
      ['POST', platform + '/' + cafe.id + '/shops', { name: 'Other Outlet' }],
      ['PATCH', platform + '/' + cafe.id, { is_active: false }]
    ]) {
      assert.equal((await ctx.api(method, url, { token, body })).status, 403, method + ' ' + url);
    }
  }
});

test('a new café gets its own admin, default shop and staff, preserving both legacy outlets', async () => {
  const { user_data: user, accessToken: token } = client;
  assert.equal(user.id, cafe.admin_id);
  assert.equal(user.role_type, 'Admin');
  assert.equal(user.is_super_admin, false);
  assert.equal(user.cafe_id, cafe.id);
  assert.equal(user.default_shop_id, cafe.shop_id);
  assert.equal(cashier.user_data.cafe_id, cafe.id);
  assert.equal(cashier.user_data.shop_id, cafe.shop_id);
  assert.equal(user.shop_id, cafe.shop_id);
  assert.deepEqual((await list('/api/shops', legacy)).map(s => s.id), [1]);
  assert.deepEqual((await list('/api/shops', ctx.tokens.cashier)).map(s => s.id), [1]);
  assert.deepEqual((await list('/api/shops', token)).map(s => s.id), [cafe.shop_id]);
  const current = await ctx.api('GET', '/api/shops/current', { token });
  assert.equal(current.body.data.id, cafe.shop_id);
  const originalStaff = await list('/api/users', legacy);
  assert.ok(!originalStaff.some(u => u.id === 4));
  assert.ok(!originalStaff.some(u => [user.id, cashier.user_data.id].includes(u.id)));
  const staff = await list('/api/users', token);
  assert.deepEqual(staff.map(u => u.id), [cashier.user_data.id]);
});

test('only the Super Admin can switch outlets', async () => {
  for (const [token, shop] of [
    [client.accessToken, 1], [client.accessToken, 2], [legacy, cafe.shop_id],
    [legacy, 2], [ctx.tokens.cashier, cafe.shop_id], [cashier.accessToken, 1]
  ]) {
    assert.equal((await ctx.api('GET', '/api/products_billing', { token, shop })).status, 403);
  }
  for (const [token, shop, own] of [
    [ctx.tokens.admin, cafe.shop_id, cafe.shop_id],
    [ctx.tokens.admin, 2, 2], [client.accessToken, cafe.shop_id, cafe.shop_id],
    [ctx.tokens.cashier, 1, 1], [cashier.accessToken, cafe.shop_id, cafe.shop_id]
  ]) {
    const r = await ctx.api('GET', '/api/shops/current', { token, shop });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.id, own);
  }
  assert.equal((await ctx.api('GET', '/api/bills/1', { token: legacy })).status, 200);
  assert.equal((await ctx.api('GET', '/api/bills/1', { token: client.accessToken })).status, 404);
});

test('shop edits, staff changes and password links stay within the requesting café', async () => {
  const token = client.accessToken;
  const edited = await ctx.api('PUT', '/api/shops/' + cafe.shop_id, {
    token, body: { receipt_footer: 'River Cafe' }
  });
  assert.equal(edited.status, 403);
  const byOwner = await ctx.api('PUT', '/api/shops/' + cafe.shop_id, {
    as: 'admin', shop: cafe.shop_id, body: { receipt_footer: 'River Cafe' }
  });
  assert.equal(byOwner.status, 200);
  assert.equal(byOwner.body.data.receipt_footer, 'River Cafe');
  const renamed = await ctx.api('PUT', '/api/users/' + cashier.user_data.id, {
    token, body: { user_name: 'riverstaff' }
  });
  assert.equal(renamed.status, 200);
  for (const [token, shop, user, ownStaff] of [
    [client.accessToken, 1, 2, cashier.user_data.id],
    [legacy, cafe.shop_id, cashier.user_data.id, 2]
  ]) {
    const path = '/api/users/' + user;
    for (const [method, url, body] of [
      ['PUT', '/api/shops/' + shop, { receipt_footer: 'Changed' }],
      ['PUT', path, { user_name: 'changed' }],
      ['POST', path + '/reset-link'],
      ['POST', path + '/revoke-sessions'],
      ['DELETE', path]
    ]) {
      const r = await ctx.api(method, url, { token, body });
      assert.ok([403, 404].includes(r.status), method + ' ' + url + ' returned ' + r.status);
    }
    const reset = await ctx.api('POST', '/api/users/' + ownStaff + '/reset-link', { token });
    assert.equal(reset.status, 201);
    assert.ok(reset.body.data.token);
    const move = await ctx.api('PUT', '/api/users/' + ownStaff, { token, body: { shop_id: shop } });
    assert.ok([400, 403].includes(move.status));
  }
});

test('a second outlet is visible only to the owner and its own staff and recorded in the audit', async () => {
  const r = await ctx.api('POST', platform + '/' + cafe.id + '/shops', {
    as: 'admin', body: { name: 'Riverside Kiosk' }
  });
  assert.equal(r.status, 201);
  const shop = r.body.data.id;
  assert.equal(r.body.data.is_active, true);
  assert.deepEqual((await list('/api/shops', client.accessToken)).map(s => s.id), [cafe.shop_id]);
  assert.deepEqual((await list('/api/shops', cashier.accessToken)).map(s => s.id), [cafe.shop_id]);
  assert.equal((await ctx.api('GET', '/api/shops/current', { token: legacy, shop })).status, 403);
  assert.equal((await ctx.api('GET', '/api/shops/current', { token: client.accessToken, shop })).status, 403);
  const current = await ctx.api('GET', '/api/shops/current', { as: 'admin', shop });
  assert.equal(current.body.data.name, 'Riverside Kiosk');
  const { rows } = await ctx.pool.query(
    'SELECT actor_id, action, details FROM platform_audit WHERE cafe_id = $1 ORDER BY id', [cafe.id]);
  assert.deepEqual(rows.map(r => [r.actor_id, r.action]), [[1, 'CAFE_CREATED'], [1, 'SHOP_CREATED']]);
  assert.equal(rows[0].details.admin_id, cafe.admin_id);
  assert.equal(rows[1].details.shop_id, shop);
  assert.ok(!JSON.stringify(rows).includes(PASSWORD));
});

test('custom roles with the same name have separate membership and menu permissions', async () => {
  const river = client.accessToken;
  async function addRole(shop) {
    const r = await ctx.api('POST', '/api/roles', { as: 'admin', shop, body: { role_type: 'Barista' } });
    assert.equal(r.status, 201, r.body.message);
    return r.body.data.id;
  }
  const first = await addRole(1);
  const second = await addRole(cafe.shop_id);
  assert.notEqual(first, second);
  for (const [token, ownRole, otherRole, ownShop, otherShop] of [
    [legacy, first, second, 1, cafe.shop_id], [river, second, first, cafe.shop_id, 1]
  ]) {
    const roles = await list('/api/roles', token);
    assert.deepEqual(roles.filter(r => r.role_type === 'Barista').map(r => r.id), [ownRole]);
    for (const [role_id, shop_id] of [[otherRole, ownShop], [ownRole, otherShop]]) {
      const body = { user_name: 'outside', email: 'outside@test.local', password: PASSWORD, role_id, shop_id };
      const denied = await ctx.api('POST', '/api/create', { token, body });
      assert.ok([400, 403].includes(denied.status));
    }
  }

  // Exercise the allowed role first to catch menu caches keyed only by the role name.
  await ctx.pool.query(`UPDATE roles SET menu = '{"side_menu":{"Material":false}}' WHERE id = $1`, [second]);
  const allowed = await createStaff(legacy, 'firstbarista', first, 1);
  const denied = await createStaff(river, 'riverbarista', second, cafe.shop_id);
  const body = { name: 'Seasonal' };
  assert.equal((await ctx.api('POST', '/api/category', { token: allowed.accessToken, body })).status, 201);
  assert.equal((await ctx.api('POST', '/api/category', { token: denied.accessToken, body })).status, 403);
});

test('suspension and expiry block existing sessions and new sign-ins for just that café', async () => {
  async function update(body) {
    const r = await ctx.api('PATCH', platform + '/' + cafe.id, { as: 'admin', body });
    assert.equal(r.status, 200, r.body.message);
  }
  for (const change of [{ is_active: false }, { expires_on: '2020-01-01' }]) {
    const emails = [signup.admin_email, cashier.user_data.email];
    const sessions = await Promise.all(emails.map(signIn));
    await update(change);
    for (const { accessToken: token } of sessions) {
      assert.equal((await ctx.api('GET', '/api/shops', { token })).status, 401);
    }
    for (const email of emails) assert.equal((await login(email)).status, 403);
    assert.equal((await ctx.api('GET', '/api/shops', { as: 'cashier' })).status, 200);
    await update({ is_active: true, expires_on: null });
    for (const { accessToken: token } of sessions) {
      assert.equal((await ctx.api('GET', '/api/shops', { token })).status, 401, 'old sessions stay revoked');
    }
    const restored = await signIn(signup.admin_email);
    assert.equal((await ctx.api('GET', '/api/shops', { token: restored.accessToken })).status, 200);
  }
});

test('duplicate email and failed admin insertion leave no partial café or outlet', async () => {
  const counts = async () => (await ctx.pool.query(`
    SELECT (SELECT COUNT(*) FROM cafes) AS cafes, (SELECT COUNT(*) FROM shops) AS shops,
           (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM platform_audit) AS audit`)).rows[0];
  const original = await counts();
  const body = { ...signup, name: 'Hill Cafe', admin_name: 'hillowner', admin_email: 'CASHIER@test.local' };
  assert.equal((await ctx.api('POST', platform, { as: 'admin', body })).status, 409);
  assert.deepEqual(await counts(), original);

  // Fail at the admin INSERT, after any application-level validation has passed.
  await ctx.pool.query("ALTER TABLE users ADD CONSTRAINT test_admin_failure CHECK (email <> 'hill@test.local')");
  try {
    const failed = await ctx.api('POST', platform, {
      as: 'admin', body: { ...body, admin_email: 'hill@test.local' }
    });
    assert.equal(failed.body.code, 'INVALID_VALUE');
    assert.deepEqual(await counts(), original);
  } finally {
    await ctx.pool.query('ALTER TABLE users DROP CONSTRAINT test_admin_failure');
  }
});
