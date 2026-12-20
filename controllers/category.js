const pool = require("../middleware/db");
const { asyncHandler, badRequest, notFoundError, conflict } = require("../helpers/http");
const { toId, toText } = require("../helpers/validate");

/* Every active category of the shop, with how many menu items use it. */
exports.getAllCategories = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name,
            (SELECT COUNT(*)::int FROM products p
              WHERE p.category_id = c.id AND p.is_active = true) AS product_count
       FROM categories c
      WHERE c.status = true AND c.shop_id = $1
      ORDER BY c.name`,
    [req.shop_id]
  );
  res.json({ success: true, data: rows });
});

/* Billing screen: only categories that have something to sell. */
exports.getAllCategoriesBilling = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name
       FROM categories c
      WHERE c.status = true AND c.shop_id = $1
        AND EXISTS (SELECT 1 FROM products p
                     WHERE p.category_id = c.id AND p.shop_id = $1
                       AND p.is_active = true AND p.is_sellable = true)
      ORDER BY c.name`,
    [req.shop_id]
  );
  res.json({ success: true, data: rows });
});

async function assertNameFree(shopId, name, exceptId = null) {
  const { rows } = await pool.query(
    `SELECT id, status FROM categories
      WHERE shop_id = $1 AND LOWER(name) = LOWER($2) AND ($3::int IS NULL OR id <> $3)`,
    [shopId, name, exceptId]
  );
  return rows[0] || null;
}

exports.createCategory = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const name = toText(req.body?.name, 100);
  if (!name) throw badRequest("INVALID_NAME", "Category name is required");

  const existing = await assertNameFree(shopId, name);
  if (existing && existing.status) throw conflict("DUPLICATE_CATEGORY", `Category "${name}" already exists`);
  if (existing) {
    // A removed category with the same name comes back instead of a duplicate.
    const { rows } = await pool.query(
      `UPDATE categories SET status = true, name = $2 WHERE id = $1 RETURNING id, name`, [existing.id, name]);
    return res.status(201).json({ success: true, data: rows[0] });
  }
  const { rows } = await pool.query(
    `INSERT INTO categories (shop_id, name, status) VALUES ($1, $2, true) RETURNING id, name`,
    [shopId, name]
  );
  res.status(201).json({ success: true, data: rows[0] });
});

exports.updateCategory = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const id = toId(req.params.id);
  const name = toText(req.body?.name, 100);
  if (!id) throw notFoundError("Category not found");
  if (!name) throw badRequest("INVALID_NAME", "Category name is required");
  if (await assertNameFree(shopId, name, id)) throw conflict("DUPLICATE_CATEGORY", `Category "${name}" already exists`);

  const { rows } = await pool.query(
    `UPDATE categories SET name = $3 WHERE id = $1 AND shop_id = $2 AND status = true RETURNING id, name`,
    [id, shopId, name]
  );
  if (!rows.length) throw notFoundError("Category not found");
  res.json({ success: true, data: rows[0] });
});

/* Hidden, never hard-deleted: old bills and reports still point at it. */
exports.deleteCategory = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Category not found");

  const { rows: used } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM products WHERE category_id = $1 AND shop_id = $2 AND is_active = true`,
    [id, shopId]
  );
  if (used[0].n > 0) {
    throw conflict("CATEGORY_IN_USE", `Move or delete its ${used[0].n} menu item(s) first`);
  }
  const { rows } = await pool.query(
    `UPDATE categories SET status = false WHERE id = $1 AND shop_id = $2 AND status = true RETURNING id`,
    [id, shopId]
  );
  if (!rows.length) throw notFoundError("Category not found");
  res.json({ success: true, message: "Category removed" });
});
