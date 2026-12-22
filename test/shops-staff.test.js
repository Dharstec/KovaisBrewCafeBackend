const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, PASSWORD } = require('./helpers/testApp');
const { provisionOwner } = require('../scripts/super-admin');

let ctx, owner;
const ownerEmail = 'platform@test.local';
const login = name => ctx.api('POST', '/api/login', { token: null, body: { login: name, password: PASSWORD } });
const create = (token, user_name, fields = {}) => ctx.api('POST', '/api/create', {
  token, body: { user_name, email: user_name + '@test.local', password: PASSWORD, role_id: 1, ...fields }
});
const update = (token, id, body) => ctx.api('PUT', '/api/users/' + id, { token, body });

before(async () => {
  ctx = await startTestApp();
  const client = await ctx.pool.connect();
  try { await provisionOwner(client, ownerEmail, PASSWORD); }
  finally { client.release(); }
  owner = (await login(ownerEmail)).body.data.accessToken;
});
after(async () => { await ctx?.stop(); });

test('an outlet admin can manage only staff in their one outlet', async () => {
  const token = ctx.tokens.admin;
  const roles = await ctx.api('GET', '/api/roles', { token });
  assert.deepEqual(roles.body.data.map(r => r.role_type), ['User', 'Manager']);
  assert.equal((await ctx.api('POST', '/api/roles', { token, body: { role_type: 'Host' } })).status, 403);
  const users = await ctx.api('GET', '/api/users', { token });
  assert.deepEqual(users.body.data.map(u => u.id).sort(), [2, 3]);
  assert.ok(users.body.data.every(u => u.shop_id === 1 && u.shop_active));

  assert.equal((await create(token, 'localstaff')).status, 200);
  const local = (await login('localstaff')).body.data.user_data;
  assert.equal(local.shop_id, 1);
  assert.equal((await update(token, local.id, { role_id: 3, shop_id: 1 })).status, 200);
  assert.equal((await login('localstaff')).body.data.user_data.role_type, 'Manager');
  assert.equal((await ctx.api('DELETE', '/api/users/' + local.id, { token })).status, 200);
});

test('request fields cannot grant admin, move staff, or bypass outlet scope', async () => {
  const token = ctx.tokens.admin;
  for (const fields of [
    { role_id: 2 }, { shop_id: 2 }, { cafe_id: 2 }, { is_super_admin: true },
    { shop_id: 0 }, { shop_id: null }, { shop_id: true }, { shop_id: [1] }, { role_id: [2] }
  ]) {
    const created = await create(token, 'outside', fields);
    assert.ok([400, 403].includes(created.status), JSON.stringify(fields));
    const edited = await update(token, 2, { ...fields, user_name: 'outside' });
    assert.ok([400, 403].includes(edited.status), JSON.stringify(fields));
  }
  assert.equal((await update(token, 1, { user_name: 'other' })).status, 404);
  assert.equal((await update(token, 4, { shop_id: 1, password: 'replacement' })).status, 404);
  assert.equal((await ctx.api('DELETE', '/api/users/4', { token })).status, 404);
  assert.equal((await login('cashier2')).status, 200);
});

test('only the Super Admin can create, assign and move an Admin account', async () => {
  assert.equal((await create(owner, 'secondadmin', { role_id: 2, shop_id: 2 })).status, 200);
  const { user_data: admin, accessToken: token } = (await login('secondadmin')).body.data;
  assert.equal(admin.shop_id, 2);
  assert.equal(admin.default_shop_id, 2);
  const users = await ctx.api('GET', '/api/users', { token });
  assert.deepEqual(users.body.data.map(u => u.id), [4]);
  assert.equal((await update(owner, admin.id, { shop_id: 1 })).status, 200);
  assert.equal((await ctx.api('GET', '/api/users', { token })).status, 401);
  assert.equal((await login('secondadmin')).body.data.user_data.shop_id, 1);
  assert.equal((await update(ctx.tokens.admin, admin.id, { role_id: 1 })).status, 404);
  assert.equal((await ctx.api('DELETE', '/api/users/' + admin.id, { as: 'admin' })).status, 404);
  assert.equal((await ctx.api('DELETE', '/api/users/' + admin.id, { token: owner })).status, 200);
});

test('a disabled outlet blocks new assignments and logins, while the owner can still move staff', async () => {
  assert.equal((await create(owner, 'outletadmin', { role_id: 2, shop_id: 2 })).status, 200);
  const account = (await login('outletadmin')).body.data.user_data;
  const setActive = is_active => ctx.api('PATCH', '/api/platform/cafes/1/shops/2', {
    token: owner, body: { is_active }
  });
  assert.equal((await setActive(false)).status, 200);
  try {
    for (const name of ['outletadmin', 'cashier2']) {
      const denied = await login(name);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'SHOP_INACTIVE');
    }
    const users = (await ctx.api('GET', '/api/users', { token: owner })).body.data;
    assert.equal(users.find(u => u.id === account.id).shop_active, false);
    assert.equal((await create(owner, 'cannotassign', { shop_id: 2 })).body.code, 'INVALID_SHOP');
    assert.equal((await update(owner, 2, { shop_id: 2 })).body.code, 'INVALID_SHOP');
    assert.equal((await update(owner, account.id, { shop_id: 1 })).status, 200);
    assert.equal((await login('outletadmin')).body.data.user_data.default_shop_id, 1);
  } finally {
    await setActive(true);
  }
});

test('reassignment during a password hash aborts stale outlet-admin writes', async t => {
  const bcrypt = require('bcryptjs');
  const hash = bcrypt.hash;
  const acting = 'actingadmin';
  assert.equal((await create(owner, acting, { role_id: 2, shop_id: 1 })).status, 200);
  const { user_data: admin, accessToken: token } = (await login(acting)).body.data;
  assert.equal((await create(token, 'movinguser')).status, 200);
  const target = (await login('movinguser')).body.data.user_data;

  // Complete a real transfer between the initial checks and each write.
  // No sleeps, timing assumptions or password changes on the owner account.
  const moves = [target.id, admin.id];
  t.mock.method(bcrypt, 'hash', async (...args) => {
    assert.equal((await update(owner, moves.shift(), { shop_id: 2 })).status, 200);
    return hash(...args);
  });
  const staleEdit = await update(token, target.id, { password: 'replacement' });
  assert.equal(staleEdit.body.code, 'USER_CHANGED');
  assert.equal((await login('movinguser')).body.data.user_data.shop_id, 2);
  const staleCreate = await create(token, 'wrongshop');
  assert.equal(staleCreate.body.code, 'SESSION_EXPIRED');
  assert.equal((await ctx.pool.query("SELECT id FROM users WHERE user_name = 'wrongshop'")).rowCount, 0);
});

test('moving, demoting or deleting a shop admin retires only their issued links', async () => {
  const issue = async (token, id) => {
    const made = await ctx.api('POST', '/api/users/' + id + '/reset-link', { token });
    assert.equal(made.status, 201);
    return made.body.data.token;
  };
  const check = token => ctx.api('POST', '/api/password/reset/check', { token: null, body: { token } });
  const unaffected = await issue(owner, 3);
  for (const action of ['move', 'demote', 'delete']) {
    const name = action + 'admin';
    assert.equal((await create(owner, name, { role_id: 2, shop_id: 1 })).status, 200);
    const { user_data: admin, accessToken } = (await login(name)).body.data;
    const issued = await issue(accessToken, 2);
    assert.equal((await check(issued)).status, 200);
    const changed = action === 'delete'
      ? await ctx.api('DELETE', '/api/users/' + admin.id, { token: owner })
      : await update(owner, admin.id, action === 'move' ? { shop_id: 2 } : { role_id: 3 });
    assert.equal(changed.status, 200);
    assert.equal((await check(issued)).status, 410);
    assert.equal((await check(unaffected)).status, 200);
  }
});
