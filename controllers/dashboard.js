const DB      = require("../middleware/dbFunctions");
const { paidBy } = require("../services/billing");

/* ─────────────────────────────────────────
   HELPER — resolve the date param
   Falls back to CURRENT_DATE if not provided
   ───────────────────────────────────────── */
function resolveDate(req) {
  const d = req.query.date;
  if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return null; // will use CURRENT_DATE in SQL
}

/* ─────────────────────────────────────────
   GET /dashboard/summary?date=YYYY-MM-DD
   ───────────────────────────────────────── */
exports.getDashboardSummary = async (req, res) => {
  try {
    const date = resolveDate(req);
    const shopId = req.shop_id;
    const dateExpr = date ? `$1::date` : `CURRENT_DATE`;
    const params   = date ? [date, shopId] : [shopId];
    const shopParam = `$${params.length}`;

    const sales = await DB.PostgresAny(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'COMPLETED')                          AS total_bills,
        COALESCE(SUM(grand_total) FILTER (WHERE status = 'COMPLETED'), 0)     AS total_sales,
        COALESCE(SUM(${paidBy('CASH')}) FILTER (WHERE status = 'COMPLETED'), 0) AS cash_total,
        COALESCE(SUM(${paidBy('UPI')})  FILTER (WHERE status = 'COMPLETED'), 0) AS upi_total,
        COALESCE(SUM(${paidBy('CARD')}) FILTER (WHERE status = 'COMPLETED'), 0) AS card_total,
        COALESCE(SUM(COALESCE(discount_amount, 0)) FILTER (WHERE status = 'COMPLETED'), 0) AS discount_total,
        COUNT(*) FILTER (WHERE status = 'VOID')                               AS void_count,
        COALESCE(SUM(grand_total) FILTER (WHERE status = 'VOID'), 0)          AS void_total
      FROM bills
      WHERE status IN ('COMPLETED', 'VOID')
        AND created_at >= ${dateExpr} AND created_at < ${dateExpr} + 1
        AND shop_id = ${shopParam}
    `, params);

    const pendingBills = await DB.PostgresAny(
      `SELECT COUNT(*) AS pending FROM bills WHERE status = 'PENDING' AND shop_id = $1`,
      [shopId]
    );

    const products = await DB.PostgresAny(
      `SELECT COUNT(*) AS count,
              COUNT(*) FILTER (WHERE is_available = false) AS sold_out
         FROM products WHERE is_active = true AND is_sellable = true AND shop_id = $1`,
      [shopId]
    );
    const categories = await DB.PostgresAny(
      `SELECT COUNT(*) FROM categories WHERE status = true AND shop_id = $1`,
      [shopId]
    );

    const totalBills = Number(sales[0].total_bills);
    const totalSales = Number(sales[0].total_sales);

    res.json({
      today_sales:    totalSales,
      today_bills:    totalBills,
      avg_bill:       totalBills ? Math.round((totalSales / totalBills) * 100) / 100 : 0,
      cash_total:     Number(sales[0].cash_total),
      upi_total:      Number(sales[0].upi_total),
      card_total:     Number(sales[0].card_total),
      discount_total: Number(sales[0].discount_total),
      void_count:     Number(sales[0].void_count),
      void_total:     Number(sales[0].void_total),
      pending_bills:  Number(pendingBills[0].pending),

      products:          Number(products[0].count),
      products_sold_out: Number(products[0].sold_out),
      categories:        Number(categories[0].count)
    });

  } catch (err) {
    console.error("Dashboard Error:", err);
    res.status(500).json({ message: "Dashboard load failed" });
  }
};

/* ─────────────────────────────────────────
   GET /dashboard/hourly_sales?date=YYYY-MM-DD
   ───────────────────────────────────────── */
exports.getHourlyItemSales = async (req, res) => {
  try {
    const date = resolveDate(req);
    const shopId = req.shop_id;
    const dateExpr = date ? `$1::date` : `CURRENT_DATE`;
    const params   = date ? [date, shopId] : [shopId];
    const shopParam = `$${params.length}`;

    const data = await DB.PostgresAny(`
      SELECT
        COALESCE(p.name, bi.product_name) AS item_name,
        TO_CHAR(DATE_TRUNC('hour', b.created_at), 'HH24:00')
          || ' - ' ||
          TO_CHAR(DATE_TRUNC('hour', b.created_at) + INTERVAL '1 hour', 'HH24:00')
          AS time_range,
        SUM(bi.qty)::INT AS total_count
      FROM bill_items bi
      JOIN bills b ON b.id = bi.bill_id
      LEFT JOIN products p ON p.id = bi.product_id
      WHERE b.status = 'COMPLETED'
        AND b.created_at::DATE = ${dateExpr}
        AND b.shop_id = ${shopParam}
      GROUP BY item_name, DATE_TRUNC('hour', b.created_at)
      ORDER BY DATE_TRUNC('hour', b.created_at)
    `, params);

    res.json(data);
  } catch (err) {
    console.error('Hourly sales failed:', err);
    res.status(500).json({ message: 'Hourly sales failed' });
  }
};

/* ──────────────────────────────────────────────────
   GET /dashboard/sales_chart
     ?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD  (range)
     ?date=YYYY-MM-DD                          (single day)
   ────────────────────────────────────────────────── */
exports.getItemSalesChart = async (req, res) => {
  try {
    const dateRx  = /^\d{4}-\d{2}-\d{2}$/;
    const todayStr = new Date().toISOString().slice(0, 10);

    const shopId = req.shop_id;
    let whereExpr, params;
    if (req.query.startDate && req.query.endDate &&
        dateRx.test(req.query.startDate) && dateRx.test(req.query.endDate)) {
      whereExpr = `DATE(b.created_at) BETWEEN $1::date AND $2::date`;
      params    = [req.query.startDate, req.query.endDate, shopId];
    } else {
      const date = resolveDate(req) || todayStr;
      whereExpr = `DATE(b.created_at) = $1::date`;
      params    = [date, shopId];
    }
    const shopParam = `$${params.length}`;

    const data = await DB.PostgresAny(`
      SELECT
        COALESCE(p.name, bi.product_name) AS item_name,
        SUM(bi.qty)::int                   AS total_count,
        SUM(bi.qty * bi.price)             AS total_revenue
      FROM bill_items bi
      JOIN bills b ON b.id = bi.bill_id
      LEFT JOIN products p ON p.id = bi.product_id
      WHERE b.status = 'COMPLETED'
        AND ${whereExpr}
        AND b.shop_id = ${shopParam}
      GROUP BY item_name
      ORDER BY total_count DESC
    `, params);

    res.json(data);
  } catch (err) {
    console.error('Item chart failed:', err);
    res.status(500).json({ message: 'Item chart failed' });
  }
};

/* ─────────────────────────────────────────
   GET /dashboard/daily_spend?date=YYYY-MM-DD
   Total daily spend + breakdown by reason
   ───────────────────────────────────────── */
exports.getDailySpend = async (req, res) => {
  try {
    const date = resolveDate(req);
    const shopId = req.shop_id;
    const dateExpr = date ? `$1::date` : `CURRENT_DATE`;
    const params   = date ? [date, shopId] : [shopId];
    const shopParam = `$${params.length}`;

    const total = await DB.PostgresAny(`
      SELECT COALESCE(SUM(amount), 0) AS total_spend
      FROM spent
      WHERE date::date = ${dateExpr} AND shop_id = ${shopParam}
    `, params);

    const breakdown = await DB.PostgresAny(`
      SELECT
        reason,
        COALESCE(SUM(amount), 0) AS total,
        COUNT(*)::INT             AS count
      FROM spent
      WHERE date::date = ${dateExpr} AND shop_id = ${shopParam}
      GROUP BY reason
      ORDER BY total DESC
    `, params);

    const records = await DB.PostgresAny(`
      SELECT id, reason, amount, TO_CHAR(created_at, 'HH12:MI AM') AS time
      FROM spent
      WHERE date::date = ${dateExpr} AND shop_id = ${shopParam}
      ORDER BY created_at DESC
    `, params);

    res.json({
      total_spend: Number(total[0].total_spend),
      breakdown,
      records
    });
  } catch (err) {
    console.error('Daily spend failed:', err);
    res.status(500).json({ message: 'Daily spend failed' });
  }
};

/* ─────────────────────────────────────────
   GET /dashboard/range_summary?start=YYYY-MM-DD&end=YYYY-MM-DD
   Sales + Expenses totals + daily breakdown for a date range
   ───────────────────────────────────────── */
exports.getRangeSummary = async (req, res) => {
  try {
    const s = req.query.start;
    const e = req.query.end;
    const dateRx = /^\d{4}-\d{2}-\d{2}$/;
    const start = (s && dateRx.test(s)) ? s : new Date(new Date().setDate(new Date().getDate() - 30)).toISOString().slice(0, 10);
    const end   = (e && dateRx.test(e)) ? e : new Date().toISOString().slice(0, 10);

    const shopId = req.shop_id;
    const sales = await DB.PostgresAny(`
      SELECT
        COALESCE(SUM(grand_total), 0) AS total_sales,
        COUNT(*)::INT                 AS total_bills,
        COALESCE(SUM(${paidBy('CASH')}), 0) AS cash_total,
        COALESCE(SUM(${paidBy('UPI')}), 0)  AS upi_total,
        COALESCE(SUM(${paidBy('CARD')}), 0) AS card_total
      FROM bills
      WHERE status = 'COMPLETED'
        AND DATE(created_at) BETWEEN $1::date AND $2::date
        AND shop_id = $3
    `, [start, end, shopId]);

    const spend = await DB.PostgresAny(`
      SELECT COALESCE(SUM(amount), 0) AS total_spend
      FROM spent
      WHERE date::date BETWEEN $1::date AND $2::date AND shop_id = $3
    `, [start, end, shopId]);

    const dailySales = await DB.PostgresAny(`
      SELECT
        DATE(created_at)               AS day,
        COALESCE(SUM(grand_total), 0)  AS sales,
        COUNT(*)::INT                  AS bills
      FROM bills
      WHERE status = 'COMPLETED'
        AND DATE(created_at) BETWEEN $1::date AND $2::date
        AND shop_id = $3
      GROUP BY DATE(created_at)
      ORDER BY day
    `, [start, end, shopId]);

    const dailySpend = await DB.PostgresAny(`
      SELECT
        date::date                    AS day,
        COALESCE(SUM(amount), 0)      AS spend
      FROM spent
      WHERE date::date BETWEEN $1::date AND $2::date AND shop_id = $3
      GROUP BY date::date
      ORDER BY day
    `, [start, end, shopId]);

    const spendBreakdown = await DB.PostgresAny(`
      SELECT
        reason,
        COALESCE(SUM(amount), 0) AS total,
        COUNT(*)::INT             AS count
      FROM spent
      WHERE date::date BETWEEN $1::date AND $2::date AND shop_id = $3
      GROUP BY reason
      ORDER BY total DESC
    `, [start, end, shopId]);

    res.json({
      start, end,
      total_sales:  Number(sales[0].total_sales),
      total_bills:  Number(sales[0].total_bills),
      cash_total:   Number(sales[0].cash_total),
      upi_total:    Number(sales[0].upi_total),
      card_total:   Number(sales[0].card_total),
      total_spend:  Number(spend[0].total_spend),
      net_profit:   Number(sales[0].total_sales) - Number(spend[0].total_spend),
      daily_sales:  dailySales,
      daily_spend:  dailySpend,
      spend_breakdown: spendBreakdown
    });
  } catch (err) {
    console.error('Range summary failed:', err);
    res.status(500).json({ message: 'Range summary failed' });
  }
};

/* ─────────────────────────────────────────
   GET /dashboard/payment_breakdown?date=YYYY-MM-DD
   Cash vs UPI counts & amounts
   ───────────────────────────────────────── */
exports.getPaymentBreakdown = async (req, res) => {
  try {
    const date = resolveDate(req);
    const shopId = req.shop_id;
    const dateExpr = date ? `$1::date` : `CURRENT_DATE`;
    const params   = date ? [date, shopId] : [shopId];
    const shopParam = `$${params.length}`;

    const data = await DB.PostgresAny(`
      SELECT
        payment_mode,
        COUNT(*)                        AS bill_count,
        COALESCE(SUM(grand_total), 0)   AS total_amount
      FROM bills
      WHERE status = 'COMPLETED'
        AND DATE(created_at) = ${dateExpr}
        AND shop_id = ${shopParam}
      GROUP BY payment_mode
      ORDER BY payment_mode
    `, params);

    res.json(data);
  } catch (err) {
    console.error('Payment breakdown failed:', err);
    res.status(500).json({ message: 'Payment breakdown failed' });
  }
};
