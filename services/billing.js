/* ─────────────────────────────────────────────────────────────────────
   Billing rules shared by the billing, coupon and report controllers.
   Everything money-related is computed here, on the server, so the
   numbers on a receipt never depend on what a browser sent.
   ───────────────────────────────────────────────────────────────────── */
const { badRequest, conflict } = require('../helpers/http');
const { round2, toId, toMoney, toText } = require('../helpers/validate');

const ORDER_TYPES   = ['DINE_IN', 'TAKEAWAY'];
const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'SPLIT'];
const MAX_LINES     = 200;
const MAX_QTY       = 999;

/* SQL fragments: what part of a bill was paid by each mode. Older bills
   only stored the split amounts for SPLIT payments, so single-mode bills
   count their whole grand_total. `a` is an optional table alias. */
const paidBy = (mode, a = '') => {
  const col = { CASH: 'cash_amount', UPI: 'upi_amount', CARD: 'card_amount' }[mode];
  return `CASE WHEN ${a}payment_mode = '${mode}' THEN ${a}grand_total
               WHEN ${a}payment_mode = 'SPLIT' THEN COALESCE(${a}${col}, 0)
               ELSE 0 END`;
};

/* ── Items ─────────────────────────────────────────────────────────── */

/** Validate cart lines; returns [{ productId|null, name, price, qty }]. */
function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) {
    throw badRequest('INVALID_ITEMS', 'Add at least one item to the bill');
  }
  if (items.length > MAX_LINES) {
    throw badRequest('INVALID_ITEMS', `A bill can have at most ${MAX_LINES} lines`);
  }
  return items.map((raw, idx) => {
    const name  = toText(raw && raw.name, 150);
    const label = name || `Line ${idx + 1}`;
    if (!name) throw badRequest('INVALID_ITEM', `${label}: item name is missing`);

    const rawId     = raw.productId;
    const hasId     = rawId !== null && rawId !== undefined && rawId !== '';
    const productId = hasId ? toId(rawId) : null;
    if (hasId && !productId) throw badRequest('INVALID_ITEM', `${label}: invalid product`);

    const price = toMoney(raw.price, { max: 1000000 });
    if (price === null) throw badRequest('INVALID_ITEM', `${label}: invalid price`);

    const qty = Number(raw.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      throw badRequest('INVALID_ITEM', `${label}: quantity must be a whole number from 1 to ${MAX_QTY}`);
    }
    return { productId, name, price, qty };
  });
}

/**
 * Every product line must belong to this shop, and fixed-price products
 * must be billed at their current menu price. Manual-price products and
 * add-on lines (no productId) are billed at the price entered.
 * Throws 409 PRICE_CHANGED with the current prices so the till can update.
 */
async function checkProducts(client, shopId, items) {
  const ids = [...new Set(items.filter(i => i.productId).map(i => i.productId))];
  if (!ids.length) return;

  const { rows } = await client.query(
    `SELECT id, name, price, is_manual_price FROM products WHERE id = ANY($1::int[]) AND shop_id = $2`,
    [ids, shopId]
  );
  const byId = new Map(rows.map(r => [r.id, r]));

  const missing = items.filter(i => i.productId && !byId.has(i.productId));
  if (missing.length) {
    throw badRequest('UNKNOWN_PRODUCT', `${missing[0].name} is not on this shop's menu`);
  }

  const changed = [];
  for (const i of items) {
    if (!i.productId) continue;
    const p = byId.get(i.productId);
    if (!p.is_manual_price && round2(p.price) !== i.price) {
      changed.push({ productId: p.id, name: p.name, price: round2(p.price) });
    }
  }
  if (changed.length) {
    const list = changed.map(c => `${c.name} is now ₹${c.price}`).join(', ');
    throw conflict('PRICE_CHANGED', `Menu prices changed: ${list}`, { items: changed });
  }
}

function subtotalOf(items) {
  return round2(items.reduce((sum, i) => sum + i.price * i.qty, 0));
}

async function replaceItems(client, billId, shopId, items) {
  await client.query(`DELETE FROM bill_items WHERE bill_id = $1`, [billId]);
  for (const i of items) {
    await client.query(
      `INSERT INTO bill_items (bill_id, product_id, product_name, price, qty, shop_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [billId, i.productId, i.name, i.price, i.qty, shopId]
    );
  }
}

/* ── Order details ─────────────────────────────────────────────────── */

function normalizeOrderType(value, fallback = 'DINE_IN') {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).toUpperCase();
  if (!ORDER_TYPES.includes(v)) throw badRequest('INVALID_ORDER_TYPE', 'Order type must be DINE_IN or TAKEAWAY');
  return v;
}

/** Next daily token for the shop: 1, 2, 3 ... restarting every day. */
async function nextToken(client, shopId, businessDate = null) {
  const { rows } = await client.query(
    `INSERT INTO bill_counters (shop_id, business_date, last_token)
     VALUES ($1, COALESCE($2::date, CURRENT_DATE), 1)
     ON CONFLICT (shop_id, business_date)
     DO UPDATE SET last_token = bill_counters.last_token + 1
     RETURNING last_token`,
    [shopId, businessDate]
  );
  return rows[0].last_token;
}

/* ── Coupons ───────────────────────────────────────────────────────── */

function couponDiscount(coupon, subtotal) {
  let discount = coupon.discount_type === 'PERCENT'
    ? (subtotal * Number(coupon.discount_value)) / 100
    : Number(coupon.discount_value);
  if (coupon.max_discount != null && Number(coupon.max_discount) > 0 && discount > Number(coupon.max_discount)) {
    discount = Number(coupon.max_discount);
  }
  if (discount > subtotal) discount = subtotal;
  return round2(Math.max(0, discount));
}

/**
 * Look up a coupon and check every rule. Returns { coupon, discount }.
 * With forUpdate the row is locked so usage limits hold under load.
 * `countUsage` is false when re-validating a bill that already used it.
 */
async function resolveCoupon(client, shopId, code, subtotal, { forUpdate = false, countUsage = true } = {}) {
  const clean = toText(code, 30);
  if (!clean) throw badRequest('INVALID_COUPON', 'Enter a coupon code');

  const { rows } = await client.query(
    `SELECT *,
            (valid_from IS NOT NULL AND valid_from > CURRENT_DATE) AS not_started,
            (valid_to   IS NOT NULL AND valid_to   < CURRENT_DATE) AS expired
       FROM coupons
      WHERE UPPER(code) = UPPER($1) AND shop_id = $2
      ORDER BY id
      LIMIT 1
      ${forUpdate ? 'FOR UPDATE' : ''}`,
    [clean, shopId]
  );
  const c = rows[0];
  if (!c || !c.is_active) throw badRequest('INVALID_COUPON', `Coupon ${clean.toUpperCase()} is not valid`);
  if (c.not_started)      throw badRequest('INVALID_COUPON', `Coupon ${c.code} is not active yet`);
  if (c.expired)          throw badRequest('INVALID_COUPON', `Coupon ${c.code} has expired`);
  if (countUsage && c.usage_limit != null && Number(c.used_count || 0) >= Number(c.usage_limit)) {
    throw badRequest('INVALID_COUPON', `Coupon ${c.code} has reached its usage limit`);
  }
  if (subtotal < Number(c.min_bill_amount || 0)) {
    throw badRequest('INVALID_COUPON', `Coupon ${c.code} needs a minimum bill of ₹${Number(c.min_bill_amount)}`);
  }
  return { coupon: c, discount: couponDiscount(c, subtotal) };
}

/* ── Payment ───────────────────────────────────────────────────────── */

/**
 * Validate how a bill of `total` is being paid.
 * Returns { payment_mode, cash_amount, upi_amount, card_amount, cash_tendered }.
 */
function resolvePayment(body, total) {
  const mode = String(body.payment_mode || '').toUpperCase();
  if (!PAYMENT_MODES.includes(mode)) {
    throw badRequest('INVALID_PAYMENT', 'Choose a payment mode: CASH, UPI, CARD or SPLIT');
  }

  const out = { payment_mode: mode, cash_amount: 0, upi_amount: 0, card_amount: 0, cash_tendered: null };

  if (mode === 'SPLIT') {
    const parts = ['cash_amount', 'upi_amount', 'card_amount'].map(k => {
      const v = body[k] === undefined || body[k] === null || body[k] === '' ? 0 : toMoney(body[k]);
      if (v === null) throw badRequest('INVALID_PAYMENT', `Invalid ${k.replace('_amount', '').toUpperCase()} amount`);
      return v;
    });
    [out.cash_amount, out.upi_amount, out.card_amount] = parts;
    const used = parts.filter(v => v > 0).length;
    const sum  = round2(parts[0] + parts[1] + parts[2]);
    if (used < 2) {
      throw badRequest('INVALID_PAYMENT', 'A split payment needs amounts in at least two modes');
    }
    if (Math.abs(sum - total) > 0.009) {
      throw badRequest('INVALID_PAYMENT', `Split amounts add up to ₹${sum.toFixed(2)} but the bill is ₹${total.toFixed(2)}`);
    }
  } else if (mode === 'CASH') {
    out.cash_amount = total;
  } else if (mode === 'UPI') {
    out.upi_amount = total;
  } else {
    out.card_amount = total;
  }

  // Cash handed over by the customer, used to print the change due.
  if (body.cash_tendered !== undefined && body.cash_tendered !== null && body.cash_tendered !== '') {
    const tendered = toMoney(body.cash_tendered);
    if (tendered === null) throw badRequest('INVALID_PAYMENT', 'Invalid cash received amount');
    if (out.cash_amount > 0) {
      if (tendered + 0.009 < out.cash_amount) {
        throw badRequest('INVALID_PAYMENT', `Cash received ₹${tendered.toFixed(2)} is less than the cash due ₹${out.cash_amount.toFixed(2)}`);
      }
      out.cash_tendered = tendered;
    }
  }
  return out;
}

/* ── Audit + snapshots ─────────────────────────────────────────────── */

async function audit(client, { shopId, billId, action, reason = null, details = null, req }) {
  await client.query(
    `INSERT INTO bill_audit (shop_id, bill_id, action, reason, details, user_id, user_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [shopId, billId, action, reason, details ? JSON.stringify(details) : null,
     req ? req.user_id ?? null : null, req ? req.user_name ?? null : null]
  );
}

const BILL_COLUMNS = `
  b.id, b.shop_id, b.status, b.token_no, b.order_type, b.customer_name,
  b.subtotal, b.discount_amount, b.coupon_code, b.coupon_discount, b.grand_total,
  b.payment_mode, b.cash_amount, b.upi_amount, b.card_amount, b.cash_tendered,
  b.created_at, b.created_by, b.created_by_name,
  b.completed_at, b.completed_by, b.completed_by_name,
  b.cancel_reason, b.cancelled_at, b.cancelled_by, b.cancelled_by_name,
  b.print_count, b.updated_at, b.local_id`;

const MONEY_FIELDS = ['subtotal', 'discount_amount', 'coupon_discount', 'grand_total',
                      'cash_amount', 'upi_amount', 'card_amount', 'cash_tendered'];

/** pg returns NUMERIC as strings; bills leave the API with real numbers. */
function numifyBill(b) {
  for (const f of MONEY_FIELDS) {
    if (b[f] !== null && b[f] !== undefined) b[f] = Number(b[f]);
  }
  return b;
}

/** Attach items to bills with one query instead of one per bill. */
async function attachItems(db, bills) {
  if (!bills.length) return bills;
  const { rows } = await db.query(
    `SELECT bill_id, product_id AS "productId", product_name AS name, price, qty
       FROM bill_items WHERE bill_id = ANY($1::int[]) ORDER BY id`,
    [bills.map(b => b.id)]
  );
  const byBill = new Map();
  for (const r of rows) {
    const { bill_id, ...item } = r;
    item.price = Number(item.price);
    if (!byBill.has(bill_id)) byBill.set(bill_id, []);
    byBill.get(bill_id).push(item);
  }
  for (const b of bills) {
    numifyBill(b);
    b.items = byBill.get(b.id) || [];
  }
  return bills;
}

async function loadBill(db, billId, shopId, { forUpdate = false } = {}) {
  const { rows } = await db.query(
    `SELECT ${BILL_COLUMNS} FROM bills b WHERE b.id = $1 AND b.shop_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [billId, shopId]
  );
  if (!rows.length) return null;
  await attachItems(db, rows);
  return rows[0];
}

module.exports = {
  ORDER_TYPES,
  PAYMENT_MODES,
  BILL_COLUMNS,
  paidBy,
  normalizeItems,
  checkProducts,
  subtotalOf,
  replaceItems,
  normalizeOrderType,
  nextToken,
  couponDiscount,
  resolveCoupon,
  resolvePayment,
  audit,
  numifyBill,
  attachItems,
  loadBill
};
