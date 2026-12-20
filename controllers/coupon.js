const pool = require("../middleware/db");
const { asyncHandler, badRequest, notFoundError, conflict } = require("../helpers/http");
const { toId, toMoney, toDate, toText } = require("../helpers/validate");
const svc = require("../services/billing");

const CODE_RX = /^[A-Z0-9_-]{3,30}$/;

/* Validate a coupon form; `partial` allows updating a subset of fields. */
function cleanCoupon(body, { partial }) {
  const out = {};
  const has = k => body[k] !== undefined;

  if (!partial || has('code')) {
    const code = toText(body.code, 30)?.toUpperCase();
    if (!code || !CODE_RX.test(code)) {
      throw badRequest('INVALID_CODE', 'Code: 3 to 30 letters, digits, - or _');
    }
    out.code = code;
  }
  if (!partial || has('discount_type')) {
    const t = String(body.discount_type || '').toUpperCase();
    if (!['AMOUNT', 'PERCENT'].includes(t)) throw badRequest('INVALID_TYPE', 'Discount type must be AMOUNT or PERCENT');
    out.discount_type = t;
  }
  if (!partial || has('discount_value')) {
    const v = toMoney(body.discount_value);
    if (!v || v <= 0) throw badRequest('INVALID_VALUE', 'Discount value must be more than 0');
    out.discount_value = v;
  }
  if ((out.discount_type || body.discount_type) === 'PERCENT' && out.discount_value > 100) {
    throw badRequest('INVALID_VALUE', 'A percentage discount cannot be more than 100');
  }
  if (has('min_bill_amount')) {
    const v = body.min_bill_amount === null || body.min_bill_amount === '' ? 0 : toMoney(body.min_bill_amount);
    if (v === null) throw badRequest('INVALID_VALUE', 'Invalid minimum bill amount');
    out.min_bill_amount = v;
  }
  if (has('max_discount')) {
    const v = body.max_discount === null || body.max_discount === '' ? null : toMoney(body.max_discount);
    if (v === null && body.max_discount !== null && body.max_discount !== '') throw badRequest('INVALID_VALUE', 'Invalid maximum discount');
    out.max_discount = v || null;
  }
  for (const k of ['valid_from', 'valid_to']) {
    if (has(k)) {
      const v = body[k] ? toDate(String(body[k]).slice(0, 10)) : null;
      if (body[k] && !v) throw badRequest('INVALID_DATE', `Invalid ${k.replace('_', ' ')}`);
      out[k] = v;
    }
  }
  if (out.valid_from && out.valid_to && out.valid_from > out.valid_to) {
    throw badRequest('INVALID_DATE', 'Valid-to must be on or after valid-from');
  }
  if (has('usage_limit')) {
    const raw = body.usage_limit;
    const v = raw === null || raw === '' ? null : Number(raw);
    if (v !== null && (!Number.isInteger(v) || v < 1)) throw badRequest('INVALID_VALUE', 'Usage limit must be a whole number above 0');
    out.usage_limit = v;
  }
  if (has('is_active')) out.is_active = !!body.is_active;
  return out;
}

async function assertCodeFree(shopId, code, exceptId = null) {
  const { rows } = await pool.query(
    `SELECT id FROM coupons WHERE shop_id = $1 AND UPPER(code) = UPPER($2) AND ($3::int IS NULL OR id <> $3)`,
    [shopId, code, exceptId]
  );
  if (rows.length) throw conflict('DUPLICATE_CODE', `Coupon code ${code} already exists`);
}

exports.createCoupon = asyncHandler(async (req, res) => {
  const c = cleanCoupon(req.body || {}, { partial: false });
  await assertCodeFree(req.shop_id, c.code);
  const cols = ['shop_id', ...Object.keys(c)];
  const vals = [req.shop_id, ...Object.values(c)];
  const { rows } = await pool.query(
    `INSERT INTO coupons (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    vals
  );
  res.status(201).json({ message: "Coupon created", coupon: rows[0] });
});

exports.getCoupons = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM coupons WHERE shop_id = $1 ORDER BY created_at DESC`, [req.shop_id]);
  res.json(rows);
});

exports.getCouponById = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  const { rows } = await pool.query(`SELECT * FROM coupons WHERE id = $1 AND shop_id = $2`, [id, req.shop_id]);
  if (!rows.length) throw notFoundError("Coupon not found");
  res.json(rows[0]);
});

exports.updateCoupon = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError("Coupon not found");
  const c = cleanCoupon(req.body || {}, { partial: true });
  if (!Object.keys(c).length) throw badRequest('NOTHING_TO_UPDATE', 'No fields to update');
  if (c.code) await assertCodeFree(req.shop_id, c.code, id);

  const cols = Object.keys(c);
  const { rows } = await pool.query(
    `UPDATE coupons SET ${cols.map((k, i) => `${k} = $${i + 3}`).join(', ')}
      WHERE id = $1 AND shop_id = $2 RETURNING *`,
    [id, req.shop_id, ...cols.map(k => c[k])]
  );
  if (!rows.length) throw notFoundError("Coupon not found");
  res.json({ message: "Coupon updated", coupon: rows[0] });
});

exports.deleteCoupon = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  const { rows } = await pool.query(
    `DELETE FROM coupons WHERE id = $1 AND shop_id = $2 RETURNING id`, [id, req.shop_id]);
  if (!rows.length) throw notFoundError("Coupon not found");
  res.json({ message: "Coupon deleted" });
});

/* Check a code against a cart total without saving anything.
   Body: { code, subtotal } -> { code, discount, payable, description } */
exports.previewCoupon = asyncHandler(async (req, res) => {
  const subtotal = toMoney(req.body?.subtotal);
  if (subtotal === null) throw badRequest('INVALID_VALUE', 'subtotal is required');
  const { coupon, discount } = await svc.resolveCoupon(pool, req.shop_id, req.body?.code, subtotal);
  res.json({
    code:        coupon.code,
    discount,
    payable:     Math.round((subtotal - discount) * 100) / 100,
    description: coupon.discount_type === 'PERCENT'
      ? `${Number(coupon.discount_value)}% off${coupon.max_discount ? ` (up to ₹${Number(coupon.max_discount)})` : ''}`
      : `₹${Number(coupon.discount_value)} off`
  });
});

/* Attach a coupon to a held bill (older clients). The coupon is counted
   as used only when the bill is completed. */
exports.applyCoupon = asyncHandler(async (req, res) => {
  const billId = toId(req.params.billId);
  const shopId = req.shop_id;
  const { rows } = await pool.query(
    `SELECT id, status, COALESCE(subtotal, grand_total) AS subtotal FROM bills WHERE id = $1 AND shop_id = $2`,
    [billId, shopId]
  );
  if (!rows.length || rows[0].status !== 'PENDING') throw badRequest('INVALID_BILL', 'Only a held bill can take a coupon');

  const subtotal = Number(rows[0].subtotal);
  const { coupon, discount } = await svc.resolveCoupon(pool, shopId, req.body?.coupon_code, subtotal);
  await pool.query(
    `UPDATE bills SET coupon_code = $3, coupon_discount = $4, updated_at = now() WHERE id = $1 AND shop_id = $2`,
    [billId, shopId, coupon.code, discount]
  );
  res.json({ coupon_code: coupon.code, coupon_discount: discount, payable: Math.round((subtotal - discount) * 100) / 100 });
});
