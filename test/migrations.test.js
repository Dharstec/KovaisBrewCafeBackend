/* The 2026-12-20 migrations, run against a copy of the real schema that
   holds legacy stock / HR data. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { createTestDatabase, config, TEST_DB } = require('./helpers/testApp');
const { migrate, listMigrationFiles } = require('../scripts/migrate');

let c;
let applied;

before(async () => {
  applied = await createTestDatabase();
  c = new Client(config(TEST_DB));
  await c.connect();
});

after(async () => {
  await c.end();
});

test('all versioned migrations apply in order', () => {
  assert.deepEqual(applied, [
    '2026-12-20_01_pos_core',
    '2026-12-20_01_super_admin',
    '2026-12-20_01_tenants',
    '2026-12-20_02_archive_inventory_hr',
    '2026-12-20_03_drop_login_otp',
    '2026-12-20_04_password_resets',
    '2026-12-22_01_outlet_access'
  ]);
});

test('ordinary users must have an outlet, and legacy assignments survive the upgrade', async () => {
  const { rows } = await c.query('SELECT id, shop_id FROM users ORDER BY id');
  assert.deepEqual(rows.map(u => u.shop_id), [1, 1, 1, 2]);
  await assert.rejects(c.query('UPDATE users SET shop_id = NULL WHERE id = 1'), /users_require_outlet/);
});

test('existing café admins keep the first active outlet in their own café and lose old sessions', async () => {
  // Recreate the prior schema inside a rolled-back transaction in the test database.
  const migration = listMigrationFiles().find(m => m.name === '2026-12-22_01_outlet_access');
  await c.query('BEGIN');
  try {
    await c.query(`
      ALTER TABLE users DROP CONSTRAINT users_require_outlet;
      UPDATE users SET shop_id = NULL WHERE id = 1;
      UPDATE shops SET is_active = false WHERE id = 1;
      INSERT INTO cafes (id, name) VALUES (20, 'Second café');
      INSERT INTO shops (id, code, name, cafe_id, is_active) VALUES
        (30, 'EAST', 'East', 20, false), (31, 'WEST', 'West', 20, true);
      INSERT INTO users (id, role_id, user_name, email, password, cafe_id, is_super_admin) VALUES
        (10, 2, 'second', 'second@test.local', 'test', 20, false),
        (11, 2, 'platform', 'platform@test.local', 'test', 1, true);
      INSERT INTO password_resets (user_id, token_hash, user_token_version, created_by, expires_at)
        VALUES (2, repeat('a',64), 0, 1, NOW() + interval '1 day'),
               (4, repeat('b',64), 0, 1, NOW() + interval '1 day');
    `);
    await c.query(migration.sql);
    const admins = await c.query('SELECT shop_id, token_version FROM users WHERE role_id = 2 ORDER BY id');
    assert.deepEqual(admins.rows.map(r => [r.shop_id, r.token_version]), [[2, 1], [31, 1], [null, 0]]);
    const links = await c.query('SELECT user_id FROM password_resets WHERE revoked_at IS NULL');
    assert.deepEqual(links.rows.map(r => r.user_id), [4]);
  } finally {
    await c.query('ROLLBACK');
  }
});

test('running migrate again changes nothing', async () => {
  const second = await migrate(c, { log: () => {} });
  assert.deepEqual(second, []);
});

test('retired tables leave public but keep every row in the archive schema', async () => {
  const retired = ['product_recipes', 'stock_logs', 'stock_batches', 'stock_counts', 'stock_entries',
                   'stock_items', 'target_items', 'targets', 'attendance', 'employee_advance',
                   'salary_payments', 'salary_records', 'employees'];
  for (const t of retired) {
    const { rows } = await c.query(`SELECT to_regclass($1) AS pub, to_regclass($2) AS arc`, [`public.${t}`, `archive.${t}`]);
    assert.equal(rows[0].pub, null, `public.${t} should be gone`);
    assert.ok(rows[0].arc, `archive.${t} should exist`);
  }
  const { rows: milk } = await c.query(`SELECT name, current_qty FROM archive.stock_items ORDER BY id`);
  assert.deepEqual(milk.map(r => r.name), ['Milk', 'Coffee Beans']);
  const { rows: emp } = await c.query(`SELECT name FROM archive.employees`);
  assert.equal(emp[0].name, 'Ravi');
  const { rows: att } = await c.query(`SELECT COUNT(*)::int AS n FROM archive.attendance`);
  assert.equal(att[0].n, 1);
});

test('product stock settings are copied to the archive before the columns are dropped', async () => {
  const { rows: cols } = await c.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'products'
        AND column_name IN ('stock_item_id', 'track_stock', 'current_qty', 'min_qty')`);
  assert.equal(cols.length, 0);

  const { rows } = await c.query(
    `SELECT product_id, stock_item_id, track_stock, current_qty::float AS current_qty
       FROM archive.products_stock_fields WHERE product_id = 1`);
  assert.deepEqual(rows[0], { product_id: 1, stock_item_id: 2, track_stock: true, current_qty: 5 });
});

test('legacy bills get a subtotal and keep their totals', async () => {
  const { rows } = await c.query(`SELECT subtotal::float, grand_total::float, order_type, print_count FROM bills WHERE id = 1`);
  assert.deepEqual(rows[0], { subtotal: 140, grand_total: 140, order_type: 'DINE_IN', print_count: 0 });
});

test('receipt settings are carried over to every shop', async () => {
  const { rows } = await c.query(`SELECT receipt_title, phone, receipt_footer, receipt_social FROM shops ORDER BY id`);
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.receipt_title, "KOVAI'S BREW CAFÉ");
    assert.equal(r.receipt_footer, 'Thank you! Visit again');
  }
});

test('category names and coupon codes are unique per shop, not globally', async () => {
  await c.query(`INSERT INTO categories (shop_id, name) VALUES (2, 'Beverages')`);
  await c.query(`INSERT INTO coupons (shop_id, code, discount_type, discount_value) VALUES (2, 'SAVE10', 'AMOUNT', 5)`);
  await assert.rejects(
    c.query(`INSERT INTO categories (shop_id, name) VALUES (1, 'Beverages')`),
    /uix_categories_shop_name/
  );
});

test('login OTP columns are removed and users get a token version', async () => {
  const { rows } = await c.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
        AND column_name IN ('otp_code', 'expires_at', 'token_version')`);
  assert.deepEqual(rows.map(r => r.column_name), ['token_version']);
});
