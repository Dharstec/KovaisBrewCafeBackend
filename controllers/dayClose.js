/* ─────────────────────────────────────────────────────────────────────
   Day close (Z report): the end-of-day summary of one shop's sales and
   the cash drawer count.

     expected cash = opening cash + cash sales − cash paid out for expenses
     variance      = counted cash − expected cash   (negative = short)

   A day can be closed once by anyone at the till; an admin or manager
   can re-close it (for example after a late correction).
   ───────────────────────────────────────────────────────────────────── */
const pool = require('../middleware/db');
const { withTransaction } = require('../helpers/tx');
const { asyncHandler, badRequest, conflict, forbidden } = require('../helpers/http');
const { round2, toDate, toMoney, toText, daysBetween } = require('../helpers/validate');
const { isManager } = require('../middleware/auth');
const { paidBy } = require('../services/billing');

const num = v => (v === null || v === undefined ? 0 : Number(v));

async function dbToday(db) {
  const { rows } = await db.query(`SELECT CURRENT_DATE::text AS d`);
  return rows[0].d;
}

/** Everything the Z report shows for one shop and day. */
async function computeDay(db, shopId, date) {
  const p = [shopId, date];
  const inDay = `b.shop_id = $1 AND b.created_at >= $2::date AND b.created_at < ($2::date + 1)`;

  const [sales, types, items, expenses, pending, shop] = await Promise.all([
    db.query(`
      SELECT COUNT(*) FILTER (WHERE b.status = 'COMPLETED')::int                        AS bills,
             COALESCE(SUM(b.subtotal)        FILTER (WHERE b.status = 'COMPLETED'), 0)  AS gross,
             COALESCE(SUM(b.discount_amount) FILTER (WHERE b.status = 'COMPLETED'), 0)  AS discounts,
             COALESCE(SUM(b.grand_total)     FILTER (WHERE b.status = 'COMPLETED'), 0)  AS net,
             COALESCE(SUM(${paidBy('CASH', 'b.')}) FILTER (WHERE b.status = 'COMPLETED'), 0) AS cash,
             COALESCE(SUM(${paidBy('UPI', 'b.')})  FILTER (WHERE b.status = 'COMPLETED'), 0) AS upi,
             COALESCE(SUM(${paidBy('CARD', 'b.')}) FILTER (WHERE b.status = 'COMPLETED'), 0) AS card,
             COUNT(*) FILTER (WHERE b.status = 'COMPLETED' AND b.coupon_code IS NOT NULL)::int AS coupon_bills,
             COUNT(*) FILTER (WHERE b.status = 'VOID')::int                             AS void_count,
             COALESCE(SUM(b.grand_total) FILTER (WHERE b.status = 'VOID'), 0)           AS void_amount,
             COUNT(*) FILTER (WHERE b.status = 'CANCELLED')::int                        AS cancelled_count,
             MIN(b.id) FILTER (WHERE b.status = 'COMPLETED')                            AS first_bill,
             MAX(b.id) FILTER (WHERE b.status = 'COMPLETED')                            AS last_bill,
             MIN(b.completed_at) FILTER (WHERE b.status = 'COMPLETED')                  AS first_at,
             MAX(b.completed_at) FILTER (WHERE b.status = 'COMPLETED')                  AS last_at
        FROM bills b
       WHERE ${inDay} AND b.status IN ('COMPLETED', 'VOID', 'CANCELLED')`, p),

    db.query(`
      SELECT b.order_type, COUNT(*)::int AS bills, COALESCE(SUM(b.grand_total), 0) AS amount
        FROM bills b
       WHERE ${inDay} AND b.status = 'COMPLETED'
       GROUP BY 1 ORDER BY 1`, p),

    db.query(`
      SELECT COALESCE(MAX(pr.name), MAX(bi.product_name)) AS name,
             SUM(bi.qty)::int AS qty,
             COALESCE(SUM(bi.price * bi.qty), 0) AS amount
        FROM bill_items bi
        JOIN bills b ON b.id = bi.bill_id
        LEFT JOIN products pr ON pr.id = bi.product_id
       WHERE ${inDay} AND b.status = 'COMPLETED'
       GROUP BY bi.product_id, CASE WHEN bi.product_id IS NULL THEN bi.product_name END
       ORDER BY qty DESC, amount DESC
       LIMIT 10`, p),

    db.query(`
      SELECT
        COALESCE((SELECT SUM(s.amount) FROM spent s
                   WHERE s.shop_id = $1 AND s.date = $2::date), 0)                     AS recorded,
        COALESCE((SELECT SUM(sp.amount) FROM spent_payments sp
                    JOIN spent s ON s.id = sp.spent_id
                   WHERE s.shop_id = $1 AND sp.payment_date = $2::date
                     AND sp.payment_mode = 'CASH'), 0)                                 AS cash_paid,
        COALESCE((SELECT SUM(sp.amount) FROM spent_payments sp
                    JOIN spent s ON s.id = sp.spent_id
                   WHERE s.shop_id = $1 AND sp.payment_date = $2::date), 0)            AS paid_all_modes`, p),

    db.query(`SELECT COUNT(*)::int AS n FROM bills b WHERE ${inDay} AND b.status = 'PENDING'`, p),

    db.query(`SELECT id, name, receipt_title FROM shops WHERE id = $1`, [shopId])
  ]);

  const s = sales.rows[0];
  const e = expenses.rows[0];
  return {
    date,
    shop: shop.rows[0] || { id: shopId },
    bills:           s.bills,
    gross:           num(s.gross),
    discounts:       num(s.discounts),
    net:             num(s.net),
    avg_bill:        s.bills ? round2(num(s.net) / s.bills) : 0,
    cash:            num(s.cash),
    upi:             num(s.upi),
    card:            num(s.card),
    coupon_bills:    s.coupon_bills,
    void_count:      s.void_count,
    void_amount:     num(s.void_amount),
    cancelled_count: s.cancelled_count,
    pending_count:   pending.rows[0].n,
    first_bill:      s.first_bill,
    last_bill:       s.last_bill,
    first_at:        s.first_at,
    last_at:         s.last_at,
    by_order_type:   types.rows.map(r => ({ ...r, amount: num(r.amount) })),
    top_items:       items.rows.map(r => ({ ...r, amount: num(r.amount) })),
    expenses: {
      recorded:       num(e.recorded),        // expenses entered for this date
      paid_all_modes: num(e.paid_all_modes),  // payments made today, any mode
      cash_paid:      num(e.cash_paid)        // payments made today in cash: leaves the drawer
    }
  };
}

function cashMath(report, openingCash, countedCash) {
  const expected = round2(openingCash + report.cash - report.expenses.cash_paid);
  return {
    opening_cash:  round2(openingCash),
    cash_sales:    report.cash,
    cash_expenses: report.expenses.cash_paid,
    expected_cash: expected,
    counted_cash:  countedCash === null ? null : round2(countedCash),
    variance:      countedCash === null ? null : round2(countedCash - expected)
  };
}

async function closingFor(db, shopId, date) {
  const { rows } = await db.query(
    `SELECT * FROM day_closings WHERE shop_id = $1 AND business_date = $2::date`, [shopId, date]);
  if (!rows.length) return null;
  const r = rows[0];
  for (const k of ['opening_cash', 'cash_sales', 'cash_expenses', 'expected_cash', 'counted_cash', 'variance', 'total_sales']) {
    r[k] = num(r[k]);
  }
  return r;
}

/* GET /day-close?date=YYYY-MM-DD */
exports.getDay = asyncHandler(async (req, res) => {
  const date = req.query.date ? toDate(String(req.query.date)) : await dbToday(pool);
  if (!date) throw badRequest('INVALID_DATE', 'Date must look like YYYY-MM-DD');

  const [report, closing, last] = await Promise.all([
    computeDay(pool, req.shop_id, date),
    closingFor(pool, req.shop_id, date),
    pool.query(
      `SELECT business_date::text AS date, counted_cash
         FROM day_closings WHERE shop_id = $1 AND business_date < $2::date
        ORDER BY business_date DESC LIMIT 1`, [req.shop_id, date])
  ]);

  const opening = closing ? closing.opening_cash : 0;
  res.json({
    date,
    report,
    cash: closing
      ? cashMath(report, closing.opening_cash, closing.counted_cash)
      : cashMath(report, opening, null),
    closing,
    previous_close: last.rows[0]
      ? { date: last.rows[0].date, counted_cash: num(last.rows[0].counted_cash) }
      : null,
    can_close: !closing || isManager(req)
  });
});

/* POST /day-close { date, opening_cash, counted_cash, notes } */
exports.closeDay = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const today = await dbToday(pool);
  const date = b.date ? toDate(String(b.date)) : today;
  if (!date) throw badRequest('INVALID_DATE', 'Date must look like YYYY-MM-DD');
  if (date > today) throw badRequest('INVALID_DATE', 'A future day cannot be closed');
  if (!isManager(req) && daysBetween(date, today) > 1) {
    throw forbidden('Only an admin or manager can close a day older than yesterday');
  }

  const opening = toMoney(b.opening_cash ?? 0);
  const counted = toMoney(b.counted_cash);
  if (opening === null) throw badRequest('INVALID_AMOUNT', 'Opening cash must be 0 or more');
  if (counted === null) throw badRequest('INVALID_AMOUNT', 'Enter the cash counted in the drawer');
  const notes = toText(b.notes, 1000);

  const saved = await withTransaction(async client => {
    // Serialise closes of the same shop/day.
    await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [req.shop_id, Number(date.replace(/-/g, ''))]);

    const existing = await closingFor(client, req.shop_id, date);
    if (existing && !isManager(req)) {
      throw conflict('ALREADY_CLOSED',
        `This day was already closed by ${existing.closed_by_name || 'someone'}. Ask an admin or manager to re-close it.`);
    }

    const report = await computeDay(client, req.shop_id, date);
    const cash   = cashMath(report, opening, counted);
    const values = [
      req.shop_id, date, cash.opening_cash, cash.cash_sales, cash.cash_expenses, cash.expected_cash,
      cash.counted_cash, cash.variance, report.net, report.bills, JSON.stringify(report), notes,
      req.user_id ?? null, req.user_name ?? null
    ];

    if (existing) {
      await client.query(
        `UPDATE day_closings
            SET opening_cash = $3, cash_sales = $4, cash_expenses = $5, expected_cash = $6,
                counted_cash = $7, variance = $8, total_sales = $9, total_bills = $10,
                summary = $11, notes = $12, closed_by = $13, closed_by_name = $14,
                closed_at = now(), updated_at = now()
          WHERE shop_id = $1 AND business_date = $2::date`, values);
    } else {
      await client.query(
        `INSERT INTO day_closings (shop_id, business_date, opening_cash, cash_sales, cash_expenses,
                                   expected_cash, counted_cash, variance, total_sales, total_bills,
                                   summary, notes, closed_by, closed_by_name)
         VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`, values);
    }
    return { report, cash, reclosed: !!existing };
  });

  const closing = await closingFor(pool, req.shop_id, date);
  res.status(saved.reclosed ? 200 : 201).json({
    message: saved.reclosed ? 'Day re-closed' : 'Day closed',
    date,
    report: saved.report,
    cash: saved.cash,
    closing
  });
});

/* GET /day-close/history?start&end */
exports.history = asyncHandler(async (req, res) => {
  const end   = req.query.end   ? toDate(String(req.query.end))   : await dbToday(pool);
  const start = req.query.start ? toDate(String(req.query.start)) : null;
  if (!end || (req.query.start && !start)) throw badRequest('INVALID_DATE', 'Dates must look like YYYY-MM-DD');

  const { rows } = await pool.query(
    `SELECT id, business_date::text AS business_date, opening_cash, cash_sales, cash_expenses,
            expected_cash, counted_cash, variance, total_sales, total_bills, notes,
            closed_by_name, closed_at, updated_at
       FROM day_closings
      WHERE shop_id = $1 AND business_date <= $2::date
        AND ($3::date IS NULL OR business_date >= $3::date)
      ORDER BY business_date DESC
      LIMIT 400`,
    [req.shop_id, end, start]
  );
  const money = ['opening_cash', 'cash_sales', 'cash_expenses', 'expected_cash', 'counted_cash', 'variance', 'total_sales'];
  res.json({ data: rows.map(r => { for (const k of money) r[k] = num(r[k]); return r; }) });
});
