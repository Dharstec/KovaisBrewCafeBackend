/* Platform operations. All routes require the protected Super Admin. */
const { randomBytes } = require('crypto');
const bcrypt = require('bcryptjs');
const pool = require('../middleware/db');
const { withTransaction } = require('../helpers/tx');
const { asyncHandler, badRequest, conflict, notFoundError } = require('../helpers/http');
const { toDate, toId } = require('../helpers/validate');
const { checkPasswordStrength } = require('./users');

const TABLE_USERS = process.env.TABLE_USERS || 'users';
const TABLE_ROLES = process.env.TABLE_ROLES || 'roles';
const SALT_ROUNDS = parseInt(process.env.SALT_ROUNDS, 10) || 10;

function textField(value, label, max, optional = false) {
  if (optional && value == null) return null;
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length > max) {
    throw badRequest('INVALID_INPUT', `${label} must be text up to ${max} characters`);
  }
  const text = value.trim();
  if (!optional && !text) throw badRequest('MISSING_VALUE', `${label} is required`);
  return text || null;
}

function expiry(value) {
  if (value === null) return null;
  if (!toDate(value) || value.startsWith('0000-')) {
    throw badRequest('INVALID_DATE', 'Enter a valid expiry date in YYYY-MM-DD format');
  }
  return value;
}

function shopDetails(body) {
  const name = textField(body.name, 'Name', 150);
  const address = textField(body.address, 'Address', 300, true);
  const phone = textField(body.phone, 'Phone', 30, true);
  if (phone && !/^[0-9+()\-\s]{6,30}$/.test(phone)) {
    throw badRequest('INVALID_PHONE', 'Enter a valid phone number');
  }
  return { name, address, phone };
}

async function insertShop(client, cafeId, { name, address, phone }) {
  const code = `C${cafeId}-${randomBytes(5).toString('hex').toUpperCase()}`;
  const { rows } = await client.query(
    `INSERT INTO shops (cafe_id, code, name, phone, address, is_active, receipt_title, receipt_footer)
     VALUES ($1, $2, $3, $4, $5, true, $3, 'Thank you! Visit again')
     RETURNING id, name, code, is_active`, [cafeId, code, name, phone, address]);
  return rows[0];
}

async function audit(client, actorId, cafeId, action, details) {
  await client.query(
    `INSERT INTO platform_audit (actor_id, cafe_id, action, details) VALUES ($1, $2, $3, $4)`,
    [actorId, cafeId, action, details]);
}

exports.getCafes = asyncHandler(async (_req, res) => {
  // Aggregate each set independently so multiple outlets and staff never multiply sales.
  const { rows } = await pool.query(`
    WITH staff AS (
      SELECT u.cafe_id, COUNT(*)::int AS user_count,
             MIN(u.id) FILTER (WHERE r.role_type = 'Admin' AND r.cafe_id IS NULL) AS admin_id
        FROM ${TABLE_USERS} u JOIN ${TABLE_ROLES} r ON r.id = u.role_id
       WHERE NOT u.is_super_admin
       GROUP BY u.cafe_id
    ), outlets AS (
      SELECT cafe_id, json_agg(json_build_object(
        'id', id, 'name', name, 'code', code, 'is_active', is_active) ORDER BY id) AS shops
        FROM shops GROUP BY cafe_id
    ), totals AS (
      SELECT s.cafe_id, COUNT(*)::int AS bill_count, SUM(b.grand_total) AS sales,
             MAX(COALESCE(b.completed_at, b.created_at)) AS last_sale_at
        FROM bills b JOIN shops s ON s.id = b.shop_id
       WHERE b.status = 'COMPLETED'
       GROUP BY s.cafe_id
    )
    SELECT c.id, c.name, c.plan, c.expires_on, c.is_active,
           COALESCE(c.expires_on < CURRENT_DATE, false) AS expired, c.expires_on - CURRENT_DATE AS days_left,
           a.id AS admin_id, a.email AS admin_email, a.user_name AS admin_name,
           COALESCE(o.shops, '[]'::json) AS shops, COALESCE(st.user_count, 0) AS user_count,
           COALESCE(t.bill_count, 0) AS bill_count, COALESCE(t.sales, 0)::float8 AS sales, t.last_sale_at
      FROM cafes c
      LEFT JOIN staff st ON st.cafe_id = c.id
      LEFT JOIN ${TABLE_USERS} a ON a.id = st.admin_id
      LEFT JOIN outlets o ON o.cafe_id = c.id
      LEFT JOIN totals t ON t.cafe_id = c.id
     ORDER BY c.id`);
  res.json({ status: 'success', data: rows });
});

exports.createCafe = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const outlet = shopDetails(body);
  const plan = textField(body.plan === undefined ? 'Monthly' : body.plan, 'Plan', 60);
  const expiresOn = expiry(body.expires_on ?? null);
  const adminName = textField(body.admin_name, 'Admin name', 255);
  const email = textField(body.admin_email, 'Admin email', 255).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email');
  checkPasswordStrength(body.password);
  const hash = await bcrypt.hash(body.password, SALT_ROUNDS);

  const data = await withTransaction(async client => {
    const { rowCount } = await client.query(`SELECT 1 FROM ${TABLE_USERS} WHERE LOWER(email) = $1`, [email]);
    if (rowCount) throw conflict('DUPLICATE_EMAIL', 'A user with this email already exists');
    const { rows: roles } = await client.query(
      `SELECT id FROM ${TABLE_ROLES} WHERE role_type = 'Admin' AND cafe_id IS NULL`);
    if (roles.length !== 1) throw conflict('INVALID_ROLE', 'The Admin role must be configured');

    const { rows: cafes } = await client.query(
      `INSERT INTO cafes (name, plan, expires_on, is_active) VALUES ($1, $2, $3, true) RETURNING id`,
      [outlet.name, plan, expiresOn]);
    const id = cafes[0].id;
    const shop = await insertShop(client, id, outlet);
    const { rows: admins } = await client.query(
      `INSERT INTO ${TABLE_USERS} (cafe_id, shop_id, role_id, user_name, email, password, is_super_admin, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, false, NOW()) RETURNING id`,
      [id, shop.id, roles[0].id, adminName, email, hash]);
    const adminId = admins[0].id;
    await audit(client, req.user_id, id, 'CAFE_CREATED', {
      shop_id: shop.id, admin_id: adminId, plan, expires_on: expiresOn
    });
    return { id, shop_id: shop.id, admin_id: adminId };
  });
  res.status(201).json({ status: 'success', data });
});

exports.updateCafe = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('Café not found');
  const body = req.body || {};
  const changes = {};
  if (body.name !== undefined) changes.name = textField(body.name, 'Name', 150);
  if (body.plan !== undefined) changes.plan = textField(body.plan, 'Plan', 60);
  if (body.expires_on !== undefined) changes.expires_on = expiry(body.expires_on);
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') throw badRequest('INVALID_STATUS', 'is_active must be a boolean');
    changes.is_active = body.is_active;
  }
  if (!Object.keys(changes).length) throw badRequest('NOTHING_TO_UPDATE', 'Nothing to update');
  if (Object.keys(body).some(key => !Object.hasOwn(changes, key))) {
    throw badRequest('INVALID_FIELD', 'Only name, plan, expires_on and is_active can be changed');
  }

  const data = await withTransaction(async client => {
    const { rows } = await client.query(
      `SELECT name, plan, expires_on, is_active FROM cafes WHERE id = $1 FOR UPDATE`, [id]);
    if (!rows.length) throw notFoundError('Café not found');
    const before = rows[0];
    const after = { ...before, ...changes };
    await client.query(
      `UPDATE cafes SET name = $2, plan = $3, expires_on = $4, is_active = $5, updated_at = NOW()
        WHERE id = $1`, [id, after.name, after.plan, after.expires_on, after.is_active]);
    if ((before.is_active && !after.is_active) || before.expires_on !== after.expires_on) {
      await client.query(
        `UPDATE ${TABLE_USERS} SET token_version = token_version + 1, updated_at = NOW()
          WHERE cafe_id = $1 AND NOT is_super_admin`, [id]);
    }
    await audit(client, req.user_id, id, 'CAFE_UPDATED', { before, after });
    return { id, ...after };
  });
  res.json({ status: 'success', data });
});

exports.createShop = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('Café not found');
  const outlet = shopDetails(req.body || {});
  const data = await withTransaction(async client => {
    const { rowCount } = await client.query('SELECT 1 FROM cafes WHERE id = $1 FOR KEY SHARE', [id]);
    if (!rowCount) throw notFoundError('Café not found');
    const shop = await insertShop(client, id, outlet);
    await audit(client, req.user_id, id, 'SHOP_CREATED', { shop_id: shop.id });
    return shop;
  });
  res.status(201).json({ status: 'success', data });
});

// Keep disabled shops in the platform directory. No bills, staff or
// configuration are removed, and re-enabling never revives old sessions.
exports.setShopAccess = asyncHandler(async (req, res) => {
  const cafeId = toId(req.params.id);
  const shopId = toId(req.params.shopId);
  if (!cafeId || !shopId) throw notFoundError('Outlet not found');
  const body = req.body || {};
  if (typeof body.is_active !== 'boolean' || Object.keys(body).length !== 1) {
    throw badRequest('INVALID_STATUS', 'Set is_active to true or false only');
  }

  const data = await withTransaction(async client => {
    const { rows: [shop] } = await client.query(
      'SELECT id, name, code, is_active FROM shops WHERE cafe_id = $1 AND id = $2 FOR UPDATE',
      [cafeId, shopId]);
    if (!shop) throw notFoundError('Outlet not found');
    if (shop.is_active === body.is_active) return shop;
    await client.query(
      'UPDATE shops SET is_active = $1, updated_at = NOW() WHERE id = $2 AND cafe_id = $3',
      [body.is_active, shopId, cafeId]);
    if (!body.is_active) {
      await client.query(
        `UPDATE ${TABLE_USERS} SET token_version = token_version + 1, updated_at = NOW()
          WHERE shop_id = $1 AND cafe_id = $2 AND NOT is_super_admin`, [shopId, cafeId]);
    }
    await audit(client, req.user_id, cafeId, body.is_active ? 'SHOP_ENABLED' : 'SHOP_DISABLED', { shop_id: shopId });
    return { ...shop, is_active: body.is_active };
  });
  res.json({ status: 'success', data });
});
