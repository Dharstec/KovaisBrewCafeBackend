/* =========================================================
   PRODUCTS — menu items, scoped per shop
   ========================================================= */
const pool = require("../middleware/db");
const { asyncHandler, badRequest, notFoundError, conflict } = require("../helpers/http");
const { round2, toId, toMoney, toText } = require("../helpers/validate");

const SHORTCUT_RX = /^[a-z0-9]{1,10}$/;

/* Billing screen: everything that can be sold today, plus sold-out items
   (flagged, so the till can show them greyed out). */
exports.getAllProductsBilling = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const params = [shopId];
  let sql = `
    SELECT p.id, p.name, p.price, p.image_url, p.category_id, p.is_manual_price,
           p.shortcut_key, p.is_available,
           c.name AS category,
           EXISTS (SELECT 1 FROM product_addons pa WHERE pa.product_id = p.id AND pa.shop_id = $1) AS has_addons
      FROM products p
      JOIN categories c ON c.id = p.category_id
     WHERE p.is_active = true AND p.is_sellable = true AND p.shop_id = $1`;

  const search = toText(req.query.search, 100);
  if (search) {
    params.push(`%${search.toLowerCase()}%`);
    sql += ` AND LOWER(p.name) LIKE $${params.length}`;
  }
  const categoryId = toId(req.query.category_id);
  if (categoryId) {
    params.push(categoryId);
    sql += ` AND p.category_id = $${params.length}`;
  }
  sql += ` ORDER BY c.name, p.name`;

  const { rows } = await pool.query(sql, params);
  res.json(rows.map(r => ({ ...r, price: Number(r.price) })));
});

/* Admin list (paginated). */
exports.getAllProducts = asyncHandler(async (req, res) => {
  const shopId   = req.shop_id;
  const pageNo   = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 10));

  const params = [shopId];
  let where = `WHERE p.is_active = true AND p.shop_id = $1`;

  const search = toText(req.query.search, 100);
  if (search) {
    params.push(`%${search.toLowerCase()}%`);
    where += ` AND (LOWER(p.name) LIKE $${params.length} OR LOWER(COALESCE(p.shortcut_key, '')) LIKE $${params.length})`;
  }
  const categoryId = toId(req.query.category_id);
  if (categoryId) {
    params.push(categoryId);
    where += ` AND p.category_id = $${params.length}`;
  }

  const { rows } = await pool.query(`
    SELECT p.id, p.name, p.price, p.image_url, p.category_id,
           p.is_sellable, p.is_manual_price, p.is_active, p.is_available,
           p.shortcut_key, c.name AS category_name,
           (SELECT COUNT(*)::int FROM product_addons pa WHERE pa.product_id = p.id) AS addon_count
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      ${where}
     ORDER BY c.name, p.name
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, (pageNo - 1) * pageSize]);

  const { rows: count } = await pool.query(`SELECT COUNT(*)::int AS total FROM products p ${where}`, params);

  res.json({
    data:       rows.map(r => ({ ...r, price: Number(r.price) })),
    page:       pageNo,
    limit:      pageSize,
    total:      count[0].total,
    totalPages: Math.ceil(count[0].total / pageSize)
  });
});

exports.getProductById = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Product not found");
  const { rows } = await pool.query(`
    SELECT p.id, p.name, p.price, p.image_url, p.category_id,
           p.is_sellable, p.is_manual_price, p.is_active, p.is_available,
           p.shortcut_key, c.name AS category_name
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.id = $1 AND p.shop_id = $2`, [id, req.shop_id]);
  if (!rows.length) throw notFoundError("Product not found");
  res.json({ ...rows[0], price: Number(rows[0].price) });
});

/* ── validation shared by create / update ── */
async function cleanProduct(body, shopId, { partial }) {
  const out = {};

  if (!partial || body.name !== undefined) {
    out.name = toText(body.name, 150);
    if (!out.name) throw badRequest("INVALID_NAME", "Product name is required");
  }
  if (!partial || body.category_id !== undefined) {
    const categoryId = toId(body.category_id);
    if (!categoryId) throw badRequest("INVALID_CATEGORY", "Choose a category");
    const { rows } = await pool.query(
      `SELECT id FROM categories WHERE id = $1 AND shop_id = $2 AND status = true`, [categoryId, shopId]);
    if (!rows.length) throw badRequest("INVALID_CATEGORY", "That category does not exist in this shop");
    out.category_id = categoryId;
  }
  if (body.is_manual_price !== undefined) out.is_manual_price = !!body.is_manual_price;
  if (body.is_sellable     !== undefined) out.is_sellable     = !!body.is_sellable;
  if (body.is_available    !== undefined) out.is_available    = !!body.is_available;
  if (body.image_url       !== undefined) out.image_url       = toText(body.image_url, 2000);

  if (!partial || body.price !== undefined || body.is_manual_price !== undefined) {
    const manual = out.is_manual_price ?? false;
    if (manual && (body.price === undefined || body.price === null || body.price === '')) {
      out.price = 0;
    } else if (body.price !== undefined) {
      const price = toMoney(body.price, { max: 1000000 });
      if (price === null) throw badRequest("INVALID_PRICE", "Enter a valid price (0 or more)");
      out.price = price;
    } else if (!partial) {
      throw badRequest("INVALID_PRICE", "Price is required (or mark the item as manual price)");
    }
  }

  if (body.shortcut_key !== undefined) {
    const key = body.shortcut_key ? String(body.shortcut_key).toLowerCase().trim() : null;
    if (key && !SHORTCUT_RX.test(key)) {
      throw badRequest("INVALID_SHORTCUT", "Shortcut code: up to 10 letters or digits");
    }
    out.shortcut_key = key || null;
  }
  return out;
}

async function assertShortcutFree(shopId, key, exceptId = null) {
  if (!key) return;
  const { rows } = await pool.query(
    `SELECT id, name FROM products
      WHERE shop_id = $1 AND shortcut_key = $2 AND ($3::int IS NULL OR id <> $3)`,
    [shopId, key, exceptId]);
  if (rows.length) {
    throw conflict("DUPLICATE_SHORTCUT", `Shortcut "${key}" is already used by ${rows[0].name}`);
  }
}

exports.createProduct = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const p = await cleanProduct(req.body || {}, shopId, { partial: false });
  await assertShortcutFree(shopId, p.shortcut_key);

  const { rows } = await pool.query(
    `INSERT INTO products (shop_id, name, category_id, price, image_url, is_sellable, is_manual_price,
                           is_available, shortcut_key, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
     RETURNING id, name, category_id, price, image_url, is_sellable, is_manual_price, is_available, shortcut_key, is_active`,
    [shopId, p.name, p.category_id, round2(p.price ?? 0), p.image_url ?? null,
     p.is_sellable ?? true, p.is_manual_price ?? false, p.is_available ?? true, p.shortcut_key ?? null]
  );
  res.status(201).json({ success: true, product: { ...rows[0], price: Number(rows[0].price) } });
});

exports.updateProduct = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Product not found");

  const body = req.body || {};
  const p = await cleanProduct(body, shopId, { partial: true });
  if (body.is_active !== undefined) p.is_active = !!body.is_active;
  if (!Object.keys(p).length) throw badRequest("NOTHING_TO_UPDATE", "No fields to update");
  if (p.shortcut_key !== undefined) await assertShortcutFree(shopId, p.shortcut_key, id);

  const cols = Object.keys(p);
  const set  = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
  const { rows } = await pool.query(
    `UPDATE products SET ${set}, updated_at = now() WHERE id = $1 AND shop_id = $2 RETURNING id`,
    [id, shopId, ...cols.map(c => p[c])]
  );
  if (!rows.length) throw notFoundError("Product not found");
  res.json({ success: true, message: "Product updated" });
});

/* Sold out today / back on sale. Any till user may flip this. */
exports.setAvailability = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Product not found");
  if (typeof req.body?.is_available !== 'boolean') {
    throw badRequest("INVALID_VALUE", "is_available must be true or false");
  }
  const { rows } = await pool.query(
    `UPDATE products SET is_available = $3, updated_at = now()
      WHERE id = $1 AND shop_id = $2 AND is_active = true
      RETURNING id, name, is_available`,
    [id, req.shop_id, req.body.is_available]
  );
  if (!rows.length) throw notFoundError("Product not found");
  res.json({ success: true, product: rows[0] });
});

/* Kept for older clients: same as setting is_available to its opposite. */
exports.toggleProduct = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Product not found");
  const { rows } = await pool.query(
    `UPDATE products SET is_available = NOT is_available, updated_at = now()
      WHERE id = $1 AND shop_id = $2 AND is_active = true
      RETURNING is_available`,
    [id, req.shop_id]
  );
  if (!rows.length) throw notFoundError("Product not found");
  res.json({ success: true, is_available: rows[0].is_available });
});

/* Soft delete: the product leaves the menu, old bills keep their lines. */
exports.deleteProduct = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Product not found");
  const { rows } = await pool.query(
    `UPDATE products SET is_active = false, shortcut_key = NULL, updated_at = now()
      WHERE id = $1 AND shop_id = $2 AND is_active = true RETURNING id`,
    [id, req.shop_id]
  );
  if (!rows.length) throw notFoundError("Product not found");
  res.json({ success: true, message: "Product deleted" });
});
