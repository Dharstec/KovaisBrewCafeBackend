/* Shops and their receipt settings (what prints at the top and bottom
   of every bill). Staff read their own profile. Only the platform owner edits. */
const pool = require("../middleware/db");
const { asyncHandler, badRequest, notFoundError } = require("../helpers/http");
const { toId, toText } = require("../helpers/validate");

const SHOP_COLUMNS = `id, cafe_id, code, name, address, phone, gstin, fssai_no,
                      receipt_title, receipt_footer, receipt_social, is_active`;

const GSTIN_RX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const FSSAI_RX = /^[0-9]{14}$/;
const PHONE_RX = /^[0-9+()\-\s]{6,30}$/;

exports.getShops = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ${SHOP_COLUMNS}, (SELECT c.name FROM cafes c WHERE c.id = shops.cafe_id) AS cafe_name
       FROM shops WHERE is_active AND ($1 OR (cafe_id = $2 AND id = $3)) ORDER BY id`,
    [req.is_super_admin, req.cafe_id, req.shop_id]);
  res.json({ status: 'success', data: rows });
});

/* The shop this request works in (header for admins, own shop otherwise). */
exports.getCurrentShop = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${SHOP_COLUMNS} FROM shops WHERE id = $1`, [req.shop_id]);
  if (!rows.length) throw notFoundError('Shop not found');
  res.json({ status: 'success', data: rows[0] });
});

exports.updateShop = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('Shop not found');
  const b = req.body || {};
  if (Object.hasOwn(b, 'is_active') || Object.hasOwn(b, 'cafe_id')) {
    throw badRequest('INVALID_FIELD', 'Change outlet access from the Cafés panel');
  }
  const out = {};

  if (b.name !== undefined) {
    out.name = toText(b.name, 150);
    if (!out.name) throw badRequest('INVALID_NAME', 'Shop name is required');
  }
  if (b.address        !== undefined) out.address        = toText(b.address, 300);
  if (b.receipt_title  !== undefined) out.receipt_title  = toText(b.receipt_title, 150);
  if (b.receipt_footer !== undefined) out.receipt_footer = toText(b.receipt_footer, 500);
  if (b.receipt_social !== undefined) out.receipt_social = toText(b.receipt_social, 100);
  if (b.phone !== undefined) {
    out.phone = toText(b.phone, 30);
    if (out.phone && !PHONE_RX.test(out.phone)) throw badRequest('INVALID_PHONE', 'Phone: digits, spaces, + - ( ) only');
  }
  if (b.gstin !== undefined) {
    out.gstin = toText(b.gstin, 20)?.toUpperCase() || null;
    if (out.gstin && !GSTIN_RX.test(out.gstin)) throw badRequest('INVALID_GSTIN', 'GSTIN must be 15 characters, e.g. 33ABCDE1234F1Z5');
  }
  if (b.fssai_no !== undefined) {
    out.fssai_no = toText(b.fssai_no, 20)?.replace(/\s/g, '') || null;
    if (out.fssai_no && !FSSAI_RX.test(out.fssai_no)) throw badRequest('INVALID_FSSAI', 'FSSAI licence number must be 14 digits');
  }

  const cols = Object.keys(out);
  if (!cols.length) throw badRequest('NOTHING_TO_UPDATE', 'Nothing to update');
  const { rows } = await pool.query(
    `UPDATE shops SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now()
      WHERE id = $1 AND cafe_id = $${cols.length + 2} AND is_active RETURNING ${SHOP_COLUMNS}`,
    [id, ...cols.map(c => out[c]), req.cafe_id]
  );
  if (!rows.length) throw notFoundError('Shop not found');
  res.json({ status: 'success', data: rows[0] });
});
