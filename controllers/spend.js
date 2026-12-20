/* Daily spend (shop expenses) and their payments. */
const pool = require('../middleware/db');
const { asyncHandler, badRequest, notFoundError } = require('../helpers/http');
const { toDate, toId, toMoney, toText } = require('../helpers/validate');

const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK'];
/* Columns the list may be sorted by (never taken raw from the URL). */
const SORTABLE = { date: 's.date', amount: 's.amount', reason: 's.reason', created_at: 's.created_at', id: 's.id' };

function cleanMode(value, fallback = 'CASH') {
  const mode = String(value || fallback).toUpperCase();
  if (!PAYMENT_MODES.includes(mode)) throw badRequest('INVALID_PAYMENT', `Payment mode must be one of ${PAYMENT_MODES.join(', ')}`);
  return mode;
}

function cleanSpend(body, { partial }) {
  const out = {};
  if (!partial || body.reason !== undefined) {
    out.reason = toText(body.reason, 300);
    if (!out.reason) throw badRequest('INVALID_REASON', 'Enter what the money was spent on');
  }
  if (!partial || body.amount !== undefined) {
    out.amount = toMoney(body.amount);
    if (!out.amount || out.amount <= 0) throw badRequest('INVALID_AMOUNT', 'Amount must be more than 0');
  }
  if (!partial || body.date !== undefined) {
    out.date = toDate(String(body.date || '').slice(0, 10));
    if (!out.date) throw badRequest('INVALID_DATE', 'Enter a valid date');
  }
  if (!partial || body.payment_mode !== undefined) out.payment_mode = cleanMode(body.payment_mode);
  return out;
}

const getAllRecords = asyncHandler(async (req, res) => {
  const shopId   = req.shop_id;
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
  const sortCol  = SORTABLE[req.query.sortColumn] || SORTABLE.date;
  const sortDir  = String(req.query.sortOrder || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

  const { rows: todayRow } = await pool.query(`SELECT CURRENT_DATE::text AS d`);
  const today     = todayRow[0].d;
  const startDate = toDate(req.query.startDate) || today;
  const endDate   = toDate(req.query.endDate)   || today;

  const params = [startDate, endDate, shopId];
  let search = '';
  const term = toText(req.query.searchTerm, 100);
  if (term) {
    params.push(`%${term.toLowerCase()}%`);
    search = ` AND (LOWER(s.reason) LIKE $${params.length} OR CAST(s.amount AS TEXT) LIKE $${params.length})`;
  }

  const [month, range, data] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total
         FROM spent
        WHERE shop_id = $1
          AND date >= date_trunc('month', CURRENT_DATE)::date
          AND date <  (date_trunc('month', CURRENT_DATE) + interval '1 month')::date`,
      [shopId]),
    pool.query(
      `SELECT COALESCE(SUM(s.amount), 0) AS total FROM spent s
        WHERE s.date BETWEEN $1::date AND $2::date AND s.shop_id = $3 ${search}`,
      params),
    pool.query(
      `SELECT s.id, s.reason, s.amount, s.date, s.payment_mode, s.created_at, s.updated_at,
              TO_CHAR(s.date, 'DD-MM-YYYY')          AS spent_date,
              COALESCE(SUM(sp.amount), 0)            AS total_paid,
              s.amount - COALESCE(SUM(sp.amount), 0) AS amount_due,
              COUNT(sp.id)                           AS payment_count,
              COUNT(*) OVER()                        AS total_count
         FROM spent s
         LEFT JOIN spent_payments sp ON sp.spent_id = s.id
        WHERE s.date BETWEEN $1::date AND $2::date AND s.shop_id = $3 ${search}
        GROUP BY s.id
        ORDER BY ${sortCol} ${sortDir}, s.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize])
  ]);

  res.json({
    status: 'success',
    data: data.rows,
    total_spent_this_month: month.rows[0].total,
    range_total: range.rows[0].total,
    total_count: data.rows.length ? parseInt(data.rows[0].total_count, 10) : 0
  });
});

const addRecord = asyncHandler(async (req, res) => {
  const s = cleanSpend(req.body || {}, { partial: false });
  const { rows } = await pool.query(
    `INSERT INTO spent (shop_id, reason, amount, date, payment_mode)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [req.shop_id, s.reason, s.amount, s.date, s.payment_mode]
  );
  res.json({ status: 'success', message: 'Item added', id: rows[0].id });
});

const updateRecord = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw notFoundError('Spend not found');
  const s = cleanSpend(req.body || {}, { partial: true });
  const cols = Object.keys(s);
  if (!cols.length) throw badRequest('NOTHING_TO_UPDATE', 'Nothing to update');

  if (s.amount !== undefined) {
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS paid FROM spent_payments WHERE spent_id = $1`, [id]);
    if (Number(rows[0].paid) > s.amount + 0.009) {
      throw badRequest('INVALID_AMOUNT', `₹${Number(rows[0].paid).toFixed(2)} is already paid; the amount cannot be lower`);
    }
  }

  const { rows } = await pool.query(
    `UPDATE spent SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}, updated_at = NOW()
      WHERE id = $1 AND shop_id = $2 RETURNING id`,
    [id, req.shop_id, ...cols.map(c => s[c])]
  );
  if (!rows.length) throw notFoundError('Spend not found');
  res.json({ status: 'success', message: 'Updated' });
});

const getUniqueReasons = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT reason FROM spent
      WHERE reason IS NOT NULL AND reason <> '' AND shop_id = $1
      ORDER BY reason ASC`,
    [req.shop_id]
  );
  res.json(rows.map(r => r.reason));
});

const deleteRecord = asyncHandler(async (req, res) => {
  const id = toId(req.params.id);
  const { rows } = await pool.query(
    `DELETE FROM spent WHERE id = $1 AND shop_id = $2 RETURNING id`, [id, req.shop_id]);
  if (!rows.length) throw notFoundError('Spend not found');
  res.json({ status: 'success', message: 'Item removed' });
});

const getPayments = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT sp.id, sp.spent_id, TO_CHAR(sp.payment_date, 'DD-MM-YYYY') AS payment_date_fmt,
            sp.payment_date, sp.amount, sp.payment_mode, sp.note, sp.created_at
       FROM spent_payments sp
       JOIN spent s ON s.id = sp.spent_id
      WHERE sp.spent_id = $1 AND s.shop_id = $2
      ORDER BY sp.payment_date ASC, sp.created_at ASC`,
    [toId(req.params.id), req.shop_id]
  );
  res.json(rows);
});

const addPayment = asyncHandler(async (req, res) => {
  const spentId = toId(req.params.id);
  const body    = req.body || {};
  const date    = toDate(String(body.payment_date || '').slice(0, 10));
  const amount  = toMoney(body.amount);
  if (!date) throw badRequest('INVALID_DATE', 'Enter a valid payment date');
  if (!amount || amount <= 0) throw badRequest('INVALID_AMOUNT', 'Payment amount must be more than 0');
  const mode = cleanMode(body.payment_mode);

  const { rows } = await pool.query(
    `SELECT amount,
            COALESCE((SELECT SUM(amount) FROM spent_payments WHERE spent_id = $1), 0) AS already_paid
       FROM spent WHERE id = $1 AND shop_id = $2`,
    [spentId, req.shop_id]
  );
  if (!rows.length) throw notFoundError('Spend not found');

  const remaining = Number(rows[0].amount) - Number(rows[0].already_paid);
  if (amount > remaining + 0.009) {
    throw badRequest('INVALID_AMOUNT', `Payment ₹${amount} exceeds remaining due ₹${remaining.toFixed(2)}`);
  }

  const { rows: saved } = await pool.query(
    `INSERT INTO spent_payments (spent_id, payment_date, amount, payment_mode, note, shop_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [spentId, date, amount, mode, toText(body.note, 500), req.shop_id]
  );
  res.json({ status: 'success', payment: saved[0] });
});

const deletePayment = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `DELETE FROM spent_payments sp
      USING spent s
      WHERE sp.id = $1 AND sp.spent_id = $2 AND s.id = sp.spent_id AND s.shop_id = $3
      RETURNING sp.id`,
    [toId(req.params.payment_id), toId(req.params.id), req.shop_id]
  );
  if (!rows.length) throw notFoundError('Payment not found');
  res.json({ status: 'success', message: 'Payment removed' });
});

module.exports = {
  getAllRecords,
  addRecord,
  updateRecord,
  deleteRecord,
  getUniqueReasons,
  getPayments,
  addPayment,
  deletePayment
};
