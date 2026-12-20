/* ─────────────────────────────────────────────────────────────────────
   Test harness: builds a throwaway database from db/baseline_schema.sql,
   fills it with legacy-style data (including stock / HR rows), runs every
   migration on top, then starts the API on a random local port.

   The database name must end in _test; it is dropped and re-created on
   every run, so it can never be the real one.
   ───────────────────────────────────────────────────────────────────── */
const fs     = require('fs');
const path   = require('path');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');

const ROOT = path.join(__dirname, '..', '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const TEST_DB = process.env.TEST_DB_NAME || 'kovais_brew_cafe_test';
if (!/_test$/.test(TEST_DB)) throw new Error(`Refusing to use "${TEST_DB}": test database names must end in _test`);
// Set before any API module loads: middleware/db opens its pool on first require.
process.env.POSTGRESQL_DATABASE = TEST_DB;

process.env.SECRET_CODE = process.env.SECRET_CODE || 'test-only-secret';
process.env.TABLE_USERS = process.env.TABLE_USERS || 'users';
process.env.TABLE_ROLES = process.env.TABLE_ROLES || 'roles';
process.env.SALT_ROUNDS = '4'; // fast hashing in tests

const PASSWORD = 'Passw0rd!';

function config(database) {
  return {
    host:     process.env.POSTGRESQL_HOST || 'localhost',
    user:     process.env.POSTGRESQL_USER || 'postgres',
    password: process.env.POSTGRESQL_PASSWORD,
    port:     parseInt(process.env.POSTGRESQL_PORT, 10) || 5432,
    database
  };
}

/* Rows as they would exist in production before the upgrade. */
async function seedLegacy(c) {
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const menu = (all) => JSON.stringify({ side_menu: {
    User: all, Billing: true, Customer: true, Material: all, Dashboard: all } });

  await c.query(`
    INSERT INTO shops (id, code, name, address) VALUES
      (1, 'SHOP1', 'Test Cafe', 'Main Road'),
      (2, 'SHOP2', 'Second Outlet', 'Side Street');
    SELECT setval('shops_id_seq', 2);

    INSERT INTO roles (id, role_type, menu, role_behaviour) VALUES
      (1, 'User',    '${menu(false)}', '{}'),
      (2, 'Admin',   '${menu(true)}',  '{}'),
      (3, 'Manager', '${menu(true)}',  '{}');
    SELECT setval('roles_id_seq', 3);
  `);

  await c.query(
    `INSERT INTO users (id, shop_id, role_id, user_name, email, password, otp_code) VALUES
       (1, 1, 2, 'owner',   'owner@test.local',   $1, '123456'),
       (2, 1, 1, 'cashier', 'cashier@test.local', $1, NULL),
       (3, 1, 3, 'manager', 'manager@test.local', $1, NULL),
       (4, 2, 1, 'cashier2','cashier2@test.local',$1, NULL);
     SELECT setval('users_id_seq', 4);`.replace(/\$1/g, `'${hash}'`)
  );

  await c.query(`
    INSERT INTO categories (id, shop_id, name) VALUES
      (1, 1, 'Beverages'), (2, 1, 'Snacks'), (3, 1, 'VEGETABLES'), (4, 2, 'Desserts');
    SELECT setval('categories_id_seq', 4);

    INSERT INTO stock_items (id, name, category_id, current_qty, min_qty, shop_id) VALUES
      (1, 'Milk', 3, 12, 2, 1), (2, 'Coffee Beans', 3, 3, 1, 1);
    SELECT setval('stock_items_id_seq', 2);

    INSERT INTO products (id, shop_id, name, category_id, price, base_unit, unit_label, stock_item_id, track_stock, current_qty, min_qty, shortcut_key) VALUES
      (1, 1, 'Coffee',      1, 100, 'pcs', 'pcs', 2,    true,  5, 1, 'cf'),
      (2, 1, 'Tea',         1,  40, 'pcs', 'pcs', NULL, false, 0, 0, 'tea'),
      (3, 1, 'Custom Cake', 2,   0, 'pcs', 'pcs', NULL, false, 0, 0, NULL),
      (4, 2, 'Brownie',     4,  90, 'pcs', 'pcs', NULL, false, 0, 0, NULL);
    UPDATE products SET is_manual_price = true WHERE id = 3;
    SELECT setval('products_id_seq', 4);

    INSERT INTO product_recipes (shop_id, sale_product_id, stock_item_id, used_qty) VALUES (1, 1, 1, 0.2);

    INSERT INTO employees (id, name, join_date, shop_id, salary_type, salary_amount) VALUES
      (1, 'Ravi', '2026-01-01', 1, 'MONTHLY', 15000);
    INSERT INTO attendance (employee_id, date, status, shop_id) VALUES (1, '2026-12-01', 'P', 1);

    INSERT INTO coupons (shop_id, code, discount_type, discount_value, min_bill_amount, max_discount, usage_limit, used_count) VALUES
      (1, 'SAVE10', 'PERCENT', 10, 100, 50, NULL, 0),
      (1, 'ONCE20', 'AMOUNT',  20, 0,  NULL, 1,    0),
      (1, 'OLD5',   'AMOUNT',   5, 0,  NULL, NULL, 0);
    UPDATE coupons SET valid_to = CURRENT_DATE - 1 WHERE code = 'OLD5';

    -- A legacy completed cash bill: no split amounts, no subtotal column yet.
    INSERT INTO bills (id, shop_id, customer_name, status, grand_total, payment_mode, created_at)
      VALUES (1, 1, 'Legacy', 'COMPLETED', 140, 'CASH', now() - interval '1 day');
    INSERT INTO bill_items (bill_id, product_id, product_name, price, qty, shop_id)
      VALUES (1, 1, 'Coffee', 100, 1, 1), (1, 2, 'Tea', 40, 1, 1);
    SELECT setval('bills_id_seq', 1);
  `);
}

async function createTestDatabase() {
  const admin = new Client(config('postgres'));
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }

  const c = new Client(config(TEST_DB));
  await c.connect();
  try {
    await c.query(fs.readFileSync(path.join(ROOT, 'db', 'baseline_schema.sql'), 'utf8'));
    await seedLegacy(c);
    const { migrate } = require('../../scripts/migrate');
    const applied = await migrate(c, { log: () => {} });
    // Admins belong to no shop once users.shop_id is nullable.
    await c.query(`UPDATE users SET shop_id = NULL WHERE id = 1`);
    return applied;
  } finally {
    await c.end();
  }
}

/** Fresh database + running API. Call stop() in after(). */
async function startTestApp() {
  // The pool connects as soon as middleware/db is required, and the line
  // below drops that database: API modules belong inside tests and hooks.
  if (require.cache[require.resolve('../../middleware/db')]) {
    throw new Error('An API module was loaded before startTestApp(); require it inside a test or hook instead');
  }
  const applied = await createTestDatabase();

  const { createApp } = require('../../app');
  const pool = require('../../middleware/db');
  if (pool.options.database !== TEST_DB) {
    throw new Error(`The API pool points at "${pool.options.database}", not ${TEST_DB}: load ./helpers/testApp before any API module`);
  }
  const app = createApp();
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const jwt = require('jsonwebtoken');
  const tokenFor = (userId) => jwt.sign({ user_id: userId, tv: 0 }, process.env.SECRET_CODE, { expiresIn: '1h' });
  const tokens = { admin: tokenFor(1), cashier: tokenFor(2), manager: tokenFor(3), cashier2: tokenFor(4) };

  async function api(method, url, { as = 'cashier', token, shop, body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const t = token !== undefined ? token : tokens[as];
    if (t) headers.Authorization = `Bearer ${t}`;
    if (shop) headers['X-Shop-Id'] = String(shop);
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  }

  async function stop() {
    await new Promise(resolve => server.close(resolve));
    await pool.end();
  }

  return { api, pool, tokens, tokenFor, stop, applied, PASSWORD, TEST_DB };
}

module.exports = { startTestApp, createTestDatabase, config, TEST_DB, PASSWORD };
