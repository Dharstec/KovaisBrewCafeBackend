/* ─────────────────────────────────────────────────────────────────────
   Reports. Every endpoint takes ?start=YYYY-MM-DD&end=YYYY-MM-DD
   (both default to today) and is scoped to the caller's shop.
   A bill belongs to the day of its created_at, like everywhere else.
   ───────────────────────────────────────────────────────────────────── */
const pool = require('../middleware/db');
const { asyncHandler, badRequest } = require('../helpers/http');
const { toDate, toId, toText, daysBetween, round2 } = require('../helpers/validate');
const { paidBy } = require('../services/billing');

const MAX_RANGE_DAYS = 400;

async function dateRange(req) {
  let start = req.query.start ? toDate(String(req.query.start)) : null;
  let end   = req.query.end   ? toDate(String(req.query.end))   : null;
  if ((req.query.start && !start) || (req.query.end && !end)) {
    throw badRequest('INVALID_DATE', 'Dates must look like YYYY-MM-DD');
  }
  if (!start || !end) {
    const { rows } = await pool.query(`SELECT CURRENT_DATE::text AS today`);
    start = start || end || rows[0].today;
    end   = end   || start;
  }
  if (start > end) throw badRequest('INVALID_DATE', 'Start date must be on or before end date');
  if (daysBetween(start, end) > MAX_RANGE_DAYS) {
    throw badRequest('RANGE_TOO_LONG', `Choose a range of at most ${MAX_RANGE_DAYS} days`);
  }
  return { start, end };
}

/* Bills of the shop whose business day is in [$2, $3]. */
const IN_RANGE = `b.shop_id = $1 AND b.created_at >= $2::date AND b.created_at < ($3::date + 1)`;

const num = v => (v === null || v === undefined ? 0 : Number(v));

/* ── Sales summary + daily breakdown ───────────────────────────────── */
exports.sales = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const p = [req.shop_id, start, end];

  const [totals, daily, modes, types, items, expenses] = await Promise.all([
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE b.status = 'COMPLETED')::int                         AS bills,
             COALESCE(SUM(b.subtotal)        FILTER (WHERE b.status = 'COMPLETED'), 0)   AS gross,
             COALESCE(SUM(b.discount_amount) FILTER (WHERE b.status = 'COMPLETED'), 0)   AS discounts,
             COALESCE(SUM(b.grand_total)     FILTER (WHERE b.status = 'COMPLETED'), 0)   AS net,
             COALESCE(SUM(${paidBy('CASH', 'b.')}) FILTER (WHERE b.status = 'COMPLETED'), 0) AS cash,
             COALESCE(SUM(${paidBy('UPI', 'b.')})  FILTER (WHERE b.status = 'COMPLETED'), 0) AS upi,
             COALESCE(SUM(${paidBy('CARD', 'b.')}) FILTER (WHERE b.status = 'COMPLETED'), 0) AS card,
             COUNT(*) FILTER (WHERE b.status = 'COMPLETED' AND b.coupon_code IS NOT NULL)::int AS coupon_bills,
             COUNT(*) FILTER (WHERE b.status = 'VOID')::int                              AS void_count,
             COALESCE(SUM(b.grand_total) FILTER (WHERE b.status = 'VOID'), 0)            AS void_amount,
             COUNT(*) FILTER (WHERE b.status = 'CANCELLED')::int                         AS cancelled_count
        FROM bills b
       WHERE ${IN_RANGE} AND b.status IN ('COMPLETED', 'VOID', 'CANCELLED')`, p),

    pool.query(`
      SELECT b.created_at::date::text AS day,
             COUNT(*)::int                                   AS bills,
             COALESCE(SUM(b.subtotal), 0)                    AS gross,
             COALESCE(SUM(b.discount_amount), 0)             AS discounts,
             COALESCE(SUM(b.grand_total), 0)                 AS net,
             COALESCE(SUM(${paidBy('CASH', 'b.')}), 0)       AS cash,
             COALESCE(SUM(${paidBy('UPI', 'b.')}), 0)        AS upi,
             COALESCE(SUM(${paidBy('CARD', 'b.')}), 0)       AS card
        FROM bills b
       WHERE ${IN_RANGE} AND b.status = 'COMPLETED'
       GROUP BY 1 ORDER BY 1`, p),

    pool.query(`
      SELECT COALESCE(b.payment_mode, 'UNKNOWN') AS payment_mode,
             COUNT(*)::int AS bills, COALESCE(SUM(b.grand_total), 0) AS amount
        FROM bills b
       WHERE ${IN_RANGE} AND b.status = 'COMPLETED'
       GROUP BY 1 ORDER BY amount DESC`, p),

    pool.query(`
      SELECT b.order_type, COUNT(*)::int AS bills, COALESCE(SUM(b.grand_total), 0) AS amount
        FROM bills b
       WHERE ${IN_RANGE} AND b.status = 'COMPLETED'
       GROUP BY 1 ORDER BY 1`, p),

    pool.query(`
      SELECT COALESCE(SUM(bi.qty), 0)::int AS qty
        FROM bill_items bi JOIN bills b ON b.id = bi.bill_id
       WHERE ${IN_RANGE} AND b.status = 'COMPLETED'`, p),

    pool.query(`
      SELECT COALESCE(SUM(s.amount), 0) AS total
        FROM spent s
       WHERE s.shop_id = $1 AND s.date BETWEEN $2::date AND $3::date`, p)
  ]);

  const t = totals.rows[0];
  const bills = t.bills;
  const net = num(t.net);
  const exp = num(expenses.rows[0].total);

  res.json({
    start, end,
    summary: {
      bills,
      items_sold:      items.rows[0].qty,
      gross:           num(t.gross),
      discounts:       num(t.discounts),
      net,
      avg_bill:        bills ? round2(net / bills) : 0,
      cash:            num(t.cash),
      upi:             num(t.upi),
      card:            num(t.card),
      coupon_bills:    t.coupon_bills,
      void_count:      t.void_count,
      void_amount:     num(t.void_amount),
      cancelled_count: t.cancelled_count,
      expenses:        exp,
      net_after_expenses: round2(net - exp)
    },
    by_payment:    modes.rows.map(r => ({ ...r, amount: num(r.amount) })),
    by_order_type: types.rows.map(r => ({ ...r, amount: num(r.amount) })),
    daily: daily.rows.map(r => ({
      day: r.day, bills: r.bills,
      gross: num(r.gross), discounts: num(r.discounts), net: num(r.net),
      cash: num(r.cash), upi: num(r.upi), card: num(r.card)
    }))
  });
});

/* ── Item-wise sales ───────────────────────────────────────────────── */
exports.items = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const params = [req.shop_id, start, end];
  let filter = '';
  const categoryId = toId(req.query.category_id);
  if (categoryId) {
    params.push(categoryId);
    filter = ` AND p.category_id = $${params.length}`;
  }

  const { rows } = await pool.query(`
    SELECT bi.product_id,
           COALESCE(MAX(p.name), MAX(bi.product_name))              AS name,
           COALESCE(MAX(c.name), CASE WHEN bi.product_id IS NULL THEN 'Add-ons' ELSE 'Uncategorised' END) AS category,
           SUM(bi.qty)::int                                          AS qty,
           COALESCE(SUM(bi.price * bi.qty), 0)                       AS amount,
           COUNT(DISTINCT bi.bill_id)::int                           AS bills
      FROM bill_items bi
      JOIN bills b           ON b.id = bi.bill_id
      LEFT JOIN products p   ON p.id = bi.product_id
      LEFT JOIN categories c ON c.id = p.category_id
     WHERE ${IN_RANGE} AND b.status = 'COMPLETED' ${filter}
     GROUP BY bi.product_id, CASE WHEN bi.product_id IS NULL THEN bi.product_name END
     ORDER BY amount DESC, qty DESC`, params);

  const total = rows.reduce((s, r) => s + num(r.amount), 0);
  res.json({
    start, end,
    total: round2(total),
    data: rows.map(r => ({
      ...r,
      amount: num(r.amount),
      share:  total ? round2((num(r.amount) / total) * 100) : 0
    }))
  });
});

/* ── Category-wise sales ───────────────────────────────────────────── */
exports.categories = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const { rows } = await pool.query(`
    SELECT COALESCE(c.name, CASE WHEN bi.product_id IS NULL THEN 'Add-ons' ELSE 'Uncategorised' END) AS category,
           SUM(bi.qty)::int                              AS qty,
           COALESCE(SUM(bi.price * bi.qty), 0)           AS amount,
           COUNT(DISTINCT COALESCE(bi.product_id::text, bi.product_name))::int AS items,
           COUNT(DISTINCT bi.bill_id)::int               AS bills
      FROM bill_items bi
      JOIN bills b           ON b.id = bi.bill_id
      LEFT JOIN products p   ON p.id = bi.product_id
      LEFT JOIN categories c ON c.id = p.category_id
     WHERE ${IN_RANGE} AND b.status = 'COMPLETED'
     GROUP BY 1
     ORDER BY amount DESC`, [req.shop_id, start, end]);

  const total = rows.reduce((s, r) => s + num(r.amount), 0);
  res.json({
    start, end,
    total: round2(total),
    data: rows.map(r => ({ ...r, amount: num(r.amount), share: total ? round2((num(r.amount) / total) * 100) : 0 }))
  });
});

/* ── Sales by hour of day (peak hours) ─────────────────────────────── */
exports.hourly = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const { rows } = await pool.query(`
    SELECT EXTRACT(HOUR FROM b.created_at)::int AS hour,
           COUNT(*)::int AS bills,
           COALESCE(SUM(b.grand_total), 0) AS net
      FROM bills b
     WHERE ${IN_RANGE} AND b.status = 'COMPLETED'
       AND b.created_at::time <> '00:00:00'  -- back-dated bills have no real time
     GROUP BY 1 ORDER BY 1`, [req.shop_id, start, end]);
  const byHour = new Map(rows.map(r => [r.hour, r]));
  res.json({
    start, end,
    data: Array.from({ length: 24 }, (_, h) => ({
      hour:  h,
      bills: byHour.get(h)?.bills || 0,
      net:   num(byHour.get(h)?.net)
    }))
  });
});

/* ── Cashier-wise: who billed, who voided ──────────────────────────── */
exports.staff = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const p = [req.shop_id, start, end];
  const [billed, voided] = await Promise.all([
    pool.query(`
      SELECT COALESCE(b.completed_by_name, b.created_by_name, 'Not recorded') AS user_name,
             COUNT(*)::int AS bills,
             COALESCE(SUM(b.grand_total), 0) AS net,
             COALESCE(SUM(b.discount_amount), 0) AS discounts,
             COALESCE(SUM(${paidBy('CASH', 'b.')}), 0) AS cash
        FROM bills b
       WHERE ${IN_RANGE} AND b.status = 'COMPLETED'
       GROUP BY 1 ORDER BY net DESC`, p),
    pool.query(`
      SELECT COALESCE(b.cancelled_by_name, 'Not recorded') AS user_name,
             COUNT(*) FILTER (WHERE b.status = 'VOID')::int      AS voids,
             COALESCE(SUM(b.grand_total) FILTER (WHERE b.status = 'VOID'), 0) AS void_amount,
             COUNT(*) FILTER (WHERE b.status = 'CANCELLED')::int AS cancels
        FROM bills b
       WHERE ${IN_RANGE} AND b.status IN ('VOID', 'CANCELLED')
       GROUP BY 1`, p)
  ]);

  const map = new Map();
  for (const r of billed.rows) {
    map.set(r.user_name, {
      user_name: r.user_name, bills: r.bills, net: num(r.net), discounts: num(r.discounts),
      cash: num(r.cash), avg_bill: r.bills ? round2(num(r.net) / r.bills) : 0,
      voids: 0, void_amount: 0, cancels: 0
    });
  }
  for (const r of voided.rows) {
    const row = map.get(r.user_name) || {
      user_name: r.user_name, bills: 0, net: 0, discounts: 0, cash: 0, avg_bill: 0,
      voids: 0, void_amount: 0, cancels: 0
    };
    row.voids = r.voids;
    row.void_amount = num(r.void_amount);
    row.cancels = r.cancels;
    map.set(r.user_name, row);
  }
  res.json({ start, end, data: [...map.values()] });
});

/* ── Voided and cancelled bills, with reasons ──────────────────────── */
exports.voids = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const { rows } = await pool.query(`
    SELECT b.id, b.token_no, b.status, b.customer_name, b.order_type,
           COALESCE(b.subtotal, b.grand_total) AS subtotal, b.grand_total, b.payment_mode,
           b.cancel_reason, b.cancelled_by_name, b.cancelled_at,
           b.created_at, b.created_by_name, b.completed_by_name
      FROM bills b
     WHERE ${IN_RANGE} AND b.status IN ('VOID', 'CANCELLED')
     ORDER BY COALESCE(b.cancelled_at, b.created_at) DESC
     LIMIT 2000`, [req.shop_id, start, end]);
  res.json({
    start, end,
    data: rows.map(r => ({ ...r, subtotal: num(r.subtotal), grand_total: num(r.grand_total) }))
  });
});

/* ── Audit trail ───────────────────────────────────────────────────── */
const AUDIT_ACTIONS = ['CREATED', 'UPDATED', 'COMPLETED', 'EDITED', 'VOIDED', 'CANCELLED', 'PRINTED', 'REPRINTED'];

exports.audit = asyncHandler(async (req, res) => {
  const { start, end } = await dateRange(req);
  const params = [req.shop_id, start, end];
  let where = `a.shop_id = $1 AND a.created_at >= $2::date AND a.created_at < ($3::date + 1)`;

  const action = toText(req.query.action, 20)?.toUpperCase();
  if (action) {
    if (!AUDIT_ACTIONS.includes(action)) throw badRequest('INVALID_ACTION', 'Unknown audit action');
    params.push(action);
    where += ` AND a.action = $${params.length}`;
  }
  const billId = toId(req.query.bill_id);
  if (billId) {
    params.push(billId);
    where += ` AND a.bill_id = $${params.length}`;
  }

  const { rows } = await pool.query(`
    SELECT a.id, a.bill_id, a.action, a.reason, a.details, a.user_name, a.created_at
      FROM bill_audit a
     WHERE ${where}
     ORDER BY a.id DESC
     LIMIT 1000`, params);
  res.json({ start, end, data: rows });
});
