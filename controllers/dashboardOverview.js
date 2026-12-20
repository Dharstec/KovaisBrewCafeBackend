/* ─────────────────────────────────────────────────────────────────────
   GET /api/dashboard/overview?date=YYYY-MM-DD

   Everything the dashboard shows, for one shop and one business day, in
   one request. Without ?date it is today (the database's date, the same
   day the bills are stored under).

   Comparisons are fair: for today, yesterday is counted only up to the
   same time of day, and "last 7 days" against the 7 days before up to the
   same time. For a past day, whole days are compared.

   Money (sales, payments, expenses, voids) is only sent to admins and
   managers. Cashiers get counts: bills, items, busy hours, held bills.
   ───────────────────────────────────────────────────────────────────── */
const pool = require('../middleware/db');
const { asyncHandler, badRequest } = require('../helpers/http');
const { toDate, round2 } = require('../helpers/validate');
const { paidBy } = require('../services/billing');
const { isManager } = require('../middleware/auth');

const TOP_ITEMS   = 8;
const RECENT      = 6;
const SOLD_OUT_NAMES = 6;

const num = v => (v === null || v === undefined ? 0 : Number(v));

exports.overview = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const money  = isManager(req);

  // Microseconds too: a bill from the same second yesterday is still "by this time".
  const { rows: [clock] } = await pool.query(
    `SELECT CURRENT_DATE::text AS today, to_char(LOCALTIME, 'HH24:MI:SS.US') AS now_time`);

  let date = clock.today;
  if (req.query.date !== undefined && req.query.date !== '') {
    date = toDate(String(req.query.date));
    if (!date) throw badRequest('INVALID_DATE', 'Dates must look like YYYY-MM-DD');
    if (date > clock.today) throw badRequest('INVALID_DATE', 'That day has not happened yet');
  }
  const isToday = date === clock.today;
  // Comparison windows end at this time of day for today, at midnight otherwise.
  const cut = isToday ? clock.now_time : '24:00:00';

  const p = [shopId, date, cut];

  const [totals, items, hourly, top, week, recent, expenses, pending, soldOut, dayClose] = await Promise.all([
    /* Totals for the day and for the comparison day (up to the same time). */
    pool.query(`
      WITH win(k, d0, d1) AS (
        VALUES ('cur', $2::date::timestamp, $2::date + interval '1 day'),
               ('prev', $2::date - interval '1 day', ($2::date - 1) + $3::interval)
      )
      SELECT w.k,
             COUNT(b.id) FILTER (WHERE b.status = 'COMPLETED')::int                         AS bills,
             COALESCE(SUM(b.grand_total)     FILTER (WHERE b.status = 'COMPLETED'), 0)      AS net,
             COALESCE(SUM(b.subtotal)        FILTER (WHERE b.status = 'COMPLETED'), 0)      AS gross,
             COALESCE(SUM(b.discount_amount) FILTER (WHERE b.status = 'COMPLETED'), 0)      AS discounts,
             COALESCE(SUM(${paidBy('CASH', 'b.')}) FILTER (WHERE b.status = 'COMPLETED'), 0) AS cash,
             COALESCE(SUM(${paidBy('UPI', 'b.')})  FILTER (WHERE b.status = 'COMPLETED'), 0) AS upi,
             COALESCE(SUM(${paidBy('CARD', 'b.')}) FILTER (WHERE b.status = 'COMPLETED'), 0) AS card,
             COUNT(b.id) FILTER (WHERE b.status = 'COMPLETED' AND b.order_type = 'TAKEAWAY')::int AS takeaway_bills,
             COALESCE(SUM(b.grand_total) FILTER (WHERE b.status = 'COMPLETED' AND b.order_type = 'TAKEAWAY'), 0) AS takeaway_amount,
             COUNT(b.id) FILTER (WHERE b.status = 'VOID')::int                              AS voids,
             COALESCE(SUM(b.grand_total) FILTER (WHERE b.status = 'VOID'), 0)               AS void_amount
        FROM win w
        LEFT JOIN bills b
               ON b.shop_id = $1 AND b.status IN ('COMPLETED', 'VOID')
              AND b.created_at >= w.d0 AND b.created_at < w.d1
       GROUP BY w.k`, p),

    /* Items sold, same two windows. */
    pool.query(`
      SELECT COALESCE(SUM(bi.qty) FILTER (WHERE b.created_at >= $2::date), 0)::int AS cur,
             COALESCE(SUM(bi.qty) FILTER (WHERE b.created_at <  $2::date
                                            AND b.created_at < ($2::date - 1) + $3::interval), 0)::int AS prev
        FROM bill_items bi JOIN bills b ON b.id = bi.bill_id
       WHERE b.shop_id = $1 AND b.status = 'COMPLETED'
         AND b.created_at >= $2::date - 1 AND b.created_at < $2::date + 1`, p),

    /* Sales by hour, the day and the whole previous day. */
    pool.query(`
      SELECT (b.created_at >= $2::date) AS cur, EXTRACT(HOUR FROM b.created_at)::int AS hour,
             COUNT(*)::int AS bills, COALESCE(SUM(b.grand_total), 0) AS net
        FROM bills b
       WHERE b.shop_id = $1 AND b.status = 'COMPLETED'
         AND b.created_at >= $2::date - 1 AND b.created_at < $2::date + 1
       GROUP BY 1, 2`, p.slice(0, 2)),

    /* Best sellers of the day. */
    pool.query(`
      SELECT COALESCE(p.name, bi.product_name) AS name,
             SUM(bi.qty)::int AS qty, COALESCE(SUM(bi.price * bi.qty), 0) AS amount
        FROM bill_items bi
        JOIN bills b ON b.id = bi.bill_id
        LEFT JOIN products p ON p.id = bi.product_id
       WHERE b.shop_id = $1 AND b.status = 'COMPLETED'
         AND b.created_at >= $2::date AND b.created_at < $2::date + 1
       GROUP BY 1
       ORDER BY qty DESC, amount DESC, name
       LIMIT ${TOP_ITEMS}`, p.slice(0, 2)),

    /* The 7 days ending on the day, and the 7 before them up to the same time. */
    pool.query(`
      SELECT d.day::date::text AS day,
             COUNT(b.id)::int AS bills, COALESCE(SUM(b.grand_total), 0) AS net,
             (SELECT COALESCE(SUM(x.grand_total), 0) FROM bills x
               WHERE x.shop_id = $1 AND x.status = 'COMPLETED'
                 AND x.created_at >= $2::date - 13 AND x.created_at < ($2::date - 7) + $3::interval) AS prev_total,
             (SELECT COUNT(*)::int FROM bills x
               WHERE x.shop_id = $1 AND x.status = 'COMPLETED'
                 AND x.created_at >= $2::date - 13 AND x.created_at < ($2::date - 7) + $3::interval) AS prev_bills
        FROM generate_series($2::date - 6, $2::date, interval '1 day') AS d(day)
        LEFT JOIN bills b
               ON b.shop_id = $1 AND b.status = 'COMPLETED'
              AND b.created_at >= d.day AND b.created_at < d.day + interval '1 day'
       GROUP BY d.day
       ORDER BY d.day`, p),

    /* Latest bills of the day. */
    pool.query(`
      SELECT b.id, b.token_no, to_char(COALESCE(b.completed_at, b.created_at), 'HH24:MI') AS time,
             b.order_type, b.payment_mode, b.grand_total, b.customer_name,
             COALESCE(b.completed_by_name, b.created_by_name) AS staff,
             (SELECT COALESCE(SUM(bi.qty), 0)::int FROM bill_items bi WHERE bi.bill_id = b.id) AS items
        FROM bills b
       WHERE b.shop_id = $1 AND b.status = 'COMPLETED'
         AND b.created_at >= $2::date AND b.created_at < $2::date + 1
       ORDER BY COALESCE(b.completed_at, b.created_at) DESC, b.id DESC
       LIMIT ${RECENT}`, p.slice(0, 2)),

    money
      ? pool.query(`
          SELECT s.id, s.reason, s.amount, COALESCE(s.payment_mode, 'CASH') AS payment_mode,
                 to_char(s.created_at, 'HH24:MI') AS time
            FROM spent s
           WHERE s.shop_id = $1 AND s.date = $2::date
           ORDER BY s.amount DESC, s.id DESC`, p.slice(0, 2))
      : { rows: [] },

    pool.query(`SELECT COUNT(*)::int AS n, to_char(MIN(created_at), 'HH24:MI') AS oldest
                  FROM bills WHERE shop_id = $1 AND status = 'PENDING'`, [shopId]),

    pool.query(`SELECT name FROM products
                 WHERE shop_id = $1 AND is_active = true AND is_sellable = true AND is_available = false
                 ORDER BY name`, [shopId]),

    /* Was the day before closed? Only asked when it had sales. */
    pool.query(`
      SELECT EXISTS (SELECT 1 FROM bills WHERE shop_id = $1 AND status = 'COMPLETED'
                        AND created_at >= $2::date - 1 AND created_at < $2::date) AS had_sales,
             EXISTS (SELECT 1 FROM day_closings WHERE shop_id = $1 AND business_date = $2::date - 1) AS closed,
             ($2::date - 1)::text AS day`, p.slice(0, 2))
  ]);

  const t = Object.fromEntries(totals.rows.map(r => [r.k, r]));
  const sum = (row) => {
    const bills = row.bills, net = num(row.net);
    return {
      bills, net, avg_bill: bills ? round2(net / bills) : 0,
      gross: num(row.gross), discounts: num(row.discounts),
      cash: num(row.cash), upi: num(row.upi), card: num(row.card),
      takeaway_bills: row.takeaway_bills, takeaway_amount: num(row.takeaway_amount),
      dine_in_bills: bills - row.takeaway_bills, dine_in_amount: round2(net - num(row.takeaway_amount)),
      voids: row.voids, void_amount: num(row.void_amount)
    };
  };
  const cur = sum(t.cur), prev = sum(t.prev);
  cur.items = items.rows[0].cur;
  prev.items = items.rows[0].prev;

  const byHour = new Map(hourly.rows.map(r => [`${r.cur}-${r.hour}`, r]));
  const hours = Array.from({ length: 24 }, (_, h) => {
    const a = byHour.get(`true-${h}`), b = byHour.get(`false-${h}`);
    return { hour: h, bills: a?.bills || 0, net: num(a?.net), prev_bills: b?.bills || 0, prev_net: num(b?.net) };
  });

  const days = week.rows.map(r => ({ day: r.day, bills: r.bills, net: num(r.net) }));
  const weekBlock = {
    days,
    total: round2(days.reduce((s, d) => s + d.net, 0)),
    bills: days.reduce((s, d) => s + d.bills, 0),
    previous_total: num(week.rows[0]?.prev_total),
    previous_bills: week.rows[0]?.prev_bills || 0
  };

  const exp = expenses.rows.map(r => ({ ...r, amount: num(r.amount) }));
  const dc = dayClose.rows[0];

  const body = {
    date,
    today: clock.today,
    is_today: isToday,
    as_of: isToday ? clock.now_time.slice(0, 5) : null,
    compare_date: dc.day,
    money,
    sales: cur,
    previous: prev,
    hourly: hours,
    top_items: top.rows.map(r => ({ name: r.name, qty: r.qty, amount: num(r.amount) })),
    week: weekBlock,
    recent_bills: recent.rows.map(r => ({ ...r, grand_total: num(r.grand_total) })),
    expenses: {
      total: round2(exp.reduce((s, e) => s + e.amount, 0)),
      cash: round2(exp.filter(e => e.payment_mode === 'CASH').reduce((s, e) => s + e.amount, 0)),
      count: exp.length,
      rows: exp
    },
    alerts: {
      pending_bills: pending.rows[0].n,
      oldest_pending: pending.rows[0].oldest,
      sold_out: soldOut.rows.length,
      sold_out_names: soldOut.rows.slice(0, SOLD_OUT_NAMES).map(r => r.name),
      unclosed_day: isToday && dc.had_sales && !dc.closed ? dc.day : null
    }
  };

  if (!money) {
    // Counts only: no sales, payments, expenses or voids for the counter.
    const counts = (s) => ({ bills: s.bills, items: s.items, takeaway_bills: s.takeaway_bills, dine_in_bills: s.dine_in_bills });
    body.sales = counts(cur);
    body.previous = counts(prev);
    body.hourly = hours.map(h => ({ hour: h.hour, bills: h.bills, prev_bills: h.prev_bills }));
    body.top_items = body.top_items.map(i => ({ name: i.name, qty: i.qty }));
    body.week = { days: days.map(d => ({ day: d.day, bills: d.bills })), bills: weekBlock.bills, previous_bills: weekBlock.previous_bills };
    body.recent_bills = body.recent_bills.map(({ grand_total, ...rest }) => rest);
    delete body.expenses;
  }

  res.set('Cache-Control', 'no-store');
  res.json(body);
});
