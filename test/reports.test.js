/* Reports, day close, receipt settings, expenses. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startTestApp } = require('./helpers/testApp');

let ctx;
let today;

before(async () => {
  ctx = await startTestApp();
  today = (await ctx.pool.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d;

  const sell = (items, extra) => ctx.api('POST', '/api/bills/checkout', {
    body: { local_id: randomUUID(), items, ...extra } });
  await sell([{ productId: 1, name: 'Coffee', price: 100, qty: 2 }], { payment_mode: 'CASH', order_type: 'TAKEAWAY' }); // 200 cash
  await sell([{ productId: 2, name: 'Tea', price: 40, qty: 1 }], { payment_mode: 'UPI' });                             //  40 upi
  await sell([{ productId: 1, name: 'Coffee', price: 100, qty: 3 }], { payment_mode: 'SPLIT', cash_amount: 100, card_amount: 200 });
  const v = await sell([{ productId: 2, name: 'Tea', price: 40, qty: 5 }], { payment_mode: 'CASH' });
  await ctx.api('POST', `/api/bills/${v.body.bill.id}/void`, { as: 'manager', body: { reason: 'Test void' } });

  // An expense of 500 for today, 120 of it paid in cash today.
  const spend = await ctx.api('POST', '/api/shop_spend', { body: { reason: 'Milk', amount: 500, date: today, payment_mode: 'CASH' } });
  await ctx.api('POST', `/api/shop_spend/${spend.body.id}/payments`, { body: { payment_date: today, amount: 120, payment_mode: 'CASH' } });
});

after(async () => { await ctx.stop(); });

test('sales report: gross, net, payment split, voids, expenses', async () => {
  const r = await ctx.api('GET', `/api/reports/sales?start=${today}&end=${today}`, { as: 'manager' });
  assert.equal(r.status, 200);
  const s = r.body.summary;
  assert.equal(s.bills, 3);
  assert.equal(s.net, 540);
  assert.equal(s.cash, 300);
  assert.equal(s.upi, 40);
  assert.equal(s.card, 200);
  assert.equal(s.void_count, 1);
  assert.equal(s.void_amount, 200);
  assert.equal(s.items_sold, 6);
  assert.equal(s.expenses, 500);
  assert.equal(s.net_after_expenses, 40);
  assert.deepEqual(r.body.by_order_type.map(t => t.order_type).sort(), ['DINE_IN', 'TAKEAWAY']);
});

test('item and category reports add up to net sales before discount', async () => {
  const items = await ctx.api('GET', `/api/reports/items?start=${today}&end=${today}`, { as: 'admin' });
  assert.deepEqual(items.body.data.map(i => [i.name, i.qty, i.amount]), [['Coffee', 5, 500], ['Tea', 1, 40]]);
  const cats = await ctx.api('GET', `/api/reports/categories?start=${today}&end=${today}`, { as: 'admin' });
  assert.equal(cats.body.total, 540);
  assert.equal(cats.body.data[0].category, 'Beverages');
});

test('staff, voids, hourly and audit reports answer', async () => {
  const staff = await ctx.api('GET', `/api/reports/staff?start=${today}&end=${today}`, { as: 'admin' });
  const cashier = staff.body.data.find(r => r.user_name === 'cashier');
  assert.equal(cashier.bills, 3);
  const manager = staff.body.data.find(r => r.user_name === 'manager');
  assert.equal(manager.voids, 1);

  const voids = await ctx.api('GET', `/api/reports/voids?start=${today}&end=${today}`, { as: 'admin' });
  assert.equal(voids.body.data[0].cancel_reason, 'Test void');

  const hourly = await ctx.api('GET', `/api/reports/hourly?start=${today}&end=${today}`, { as: 'admin' });
  assert.equal(hourly.body.data.length, 24);
  assert.equal(hourly.body.data.reduce((s, h) => s + h.bills, 0), 3);

  const audit = await ctx.api('GET', `/api/reports/audit?start=${today}&end=${today}&action=VOIDED`, { as: 'admin' });
  assert.equal(audit.body.data.length, 1);

  assert.equal((await ctx.api('GET', '/api/reports/sales?start=2026-13-01&end=2026-12-01', { as: 'admin' })).status, 400);
});

test('day close: expected cash = opening + cash sales − cash paid out', async () => {
  const view = await ctx.api('GET', `/api/day-close?date=${today}`);
  assert.equal(view.status, 200);
  assert.equal(view.body.report.cash, 300);
  assert.equal(view.body.report.expenses.cash_paid, 120);
  assert.equal(view.body.closing, null);

  const close = await ctx.api('POST', '/api/day-close', {
    body: { date: today, opening_cash: 1000, counted_cash: 1170, notes: 'Short by 10' } });
  assert.equal(close.status, 201);
  assert.equal(close.body.cash.expected_cash, 1180);
  assert.equal(close.body.cash.variance, -10);
  assert.equal(close.body.closing.closed_by_name, 'cashier');

  const again = await ctx.api('POST', '/api/day-close', { body: { date: today, opening_cash: 1000, counted_cash: 1180 } });
  assert.equal(again.status, 409);

  const reclose = await ctx.api('POST', '/api/day-close', {
    as: 'manager', body: { date: today, opening_cash: 1000, counted_cash: 1180 } });
  assert.equal(reclose.status, 200);
  assert.equal(reclose.body.cash.variance, 0);

  const future = await ctx.api('POST', '/api/day-close', { as: 'manager', body: { date: '2999-01-01', counted_cash: 0 } });
  assert.equal(future.status, 400);

  const hist = await ctx.api('GET', '/api/day-close/history');
  assert.equal(hist.body.data[0].business_date, today);
});

test('receipt settings: Super Admin edits, values validated, everyone reads their own', async () => {
  assert.equal((await ctx.api('PUT', '/api/shops/1', { as: 'admin', body: { name: 'Renamed' } })).status, 403);
  await ctx.pool.query('UPDATE users SET is_super_admin = true, shop_id = NULL WHERE id = 1');
  const bad = await ctx.api('PUT', '/api/shops/1', { as: 'admin', body: { gstin: '12345' } });
  assert.equal(bad.status, 400);
  const ok = await ctx.api('PUT', '/api/shops/1', {
    as: 'admin', body: { gstin: '33abcde1234f1z5', fssai_no: '1234 5678 9012 34', receipt_footer: 'Come again!' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.gstin, '33ABCDE1234F1Z5');
  assert.equal(ok.body.data.fssai_no, '12345678901234');

  const current = await ctx.api('GET', '/api/shops/current');
  assert.equal(current.body.data.receipt_footer, 'Come again!');
});

test('expenses: sort column cannot inject SQL, edits work, overpayment refused', async () => {
  const inj = await ctx.api('GET', `/api/shop_spend?sortColumn=${encodeURIComponent('id; DROP TABLE bills; --')}&startDate=${today}&endDate=${today}`);
  assert.equal(inj.status, 200);
  const { rows } = await ctx.pool.query(`SELECT to_regclass('public.bills') AS t`);
  assert.ok(rows[0].t);

  const id = inj.body.data[0].id;
  const upd = await ctx.api('PUT', `/api/shop_spend/${id}`, { body: { reason: 'Milk and curd', amount: 520, date: today, payment_mode: 'CASH' } });
  assert.equal(upd.status, 200);
  const tooLow = await ctx.api('PUT', `/api/shop_spend/${id}`, { body: { amount: 100 } });
  assert.equal(tooLow.status, 400);
  const over = await ctx.api('POST', `/api/shop_spend/${id}/payments`, { body: { payment_date: today, amount: 1000, payment_mode: 'CASH' } });
  assert.equal(over.status, 400);
});

test('dashboard summary has card totals and voids, and no stock/HR fields', async () => {
  const r = await ctx.api('GET', `/api/dashboard/summary?date=${today}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.today_sales, 540);
  assert.equal(r.body.card_total, 200);
  assert.equal(r.body.void_count, 1);
  for (const gone of ['employees', 'attendance', 'stock']) assert.equal(r.body[gone], undefined);
});

test('health endpoint reports the schema as current', async () => {
  const r = await ctx.api('GET', '/api/health', { token: null });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.pending_migrations, []);
});
