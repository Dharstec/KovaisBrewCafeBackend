/* Dashboard overview: one request, fair comparisons, money only for managers. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startTestApp } = require('./helpers/testApp');

let ctx, today, yesterday, lateYesterday;

before(async () => {
  ctx = await startTestApp();
  const d = (await ctx.pool.query(
    `SELECT CURRENT_DATE::text AS t, (CURRENT_DATE - 1)::text AS y, LOCALTIME < '23:58' AS room`)).rows[0];
  today = d.t; yesterday = d.y; lateYesterday = d.room;

  const sell = (items, extra) => ctx.api('POST', '/api/bills/checkout', {
    body: { local_id: randomUUID(), items, ...extra } });
  await sell([{ productId: 1, name: 'Coffee', price: 100, qty: 2 }], { payment_mode: 'CASH', order_type: 'TAKEAWAY' }); // 200 cash
  await sell([{ productId: 2, name: 'Tea', price: 40, qty: 1 }], { payment_mode: 'UPI' });                             //  40 upi
  await sell([{ productId: 1, name: 'Coffee', price: 100, qty: 3 }], { payment_mode: 'SPLIT', cash_amount: 100, card_amount: 200 });
  const v = await sell([{ productId: 2, name: 'Tea', price: 40, qty: 5 }], { payment_mode: 'CASH' });
  await ctx.api('POST', `/api/bills/${v.body.bill.id}/void`, { as: 'manager', body: { reason: 'Test void' } });

  // A held bill, a sold-out item and an expense.
  await ctx.api('POST', '/api/bills', { body: { items: [{ productId: 2, name: 'Tea', price: 40, qty: 1 }] } });
  await ctx.api('PATCH', '/api/products/2/availability', { as: 'manager', body: { is_available: false } });
  await ctx.api('POST', '/api/shop_spend', { body: { reason: 'Milk', amount: 500, date: today, payment_mode: 'CASH' } });

  // Seed data already has one bill yesterday (140, 2 items) from before now.
  // This one is later in the day than now, so "yesterday by this time" leaves it out.
  if (lateYesterday) {
    await ctx.pool.query(`
      INSERT INTO bills (shop_id, status, grand_total, subtotal, payment_mode, created_at)
      VALUES (1, 'COMPLETED', 999, 999, 'UPI', (CURRENT_DATE - 1) + (LOCALTIME + interval '1 minute'))`);
  }
});

after(async () => { await ctx.stop(); });

test('managers get today with payments, order types, voids and items', async () => {
  const r = await ctx.api('GET', '/api/dashboard/overview', { as: 'manager' });
  assert.equal(r.status, 200);
  const b = r.body;
  assert.equal(b.date, today);
  assert.equal(b.is_today, true);
  assert.match(b.as_of, /^\d{2}:\d{2}$/);
  assert.equal(b.money, true);
  assert.deepEqual(
    [b.sales.bills, b.sales.net, b.sales.avg_bill, b.sales.items],
    [3, 540, 180, 6]);
  assert.deepEqual([b.sales.cash, b.sales.upi, b.sales.card], [300, 40, 200]);
  assert.deepEqual([b.sales.takeaway_bills, b.sales.takeaway_amount, b.sales.dine_in_bills, b.sales.dine_in_amount],
    [1, 200, 2, 340]);
  assert.deepEqual([b.sales.voids, b.sales.void_amount], [1, 200]);
});

test('yesterday is compared up to the same time of day', async () => {
  const b = (await ctx.api('GET', '/api/dashboard/overview', { as: 'manager' })).body;
  assert.equal(b.compare_date, yesterday);
  assert.deepEqual([b.previous.bills, b.previous.net, b.previous.items], [1, 140, 2]);
  // The hourly line shows all of yesterday, the later bill included.
  const sum = (k) => b.hourly.reduce((s, h) => s + h[k], 0);
  assert.equal(b.hourly.length, 24);
  assert.equal(sum('bills'), 3);
  assert.equal(sum('net'), 540);
  assert.equal(sum('prev_net'), lateYesterday ? 1139 : 140);
});

test('best sellers, last 7 days, latest bills and expenses', async () => {
  const b = (await ctx.api('GET', '/api/dashboard/overview', { as: 'admin', shop: 1 })).body;
  assert.deepEqual(b.top_items.map(i => [i.name, i.qty, i.amount]), [['Coffee', 5, 500], ['Tea', 1, 40]]);

  assert.equal(b.week.days.length, 7);
  assert.equal(b.week.days[6].day, today);
  assert.equal(b.week.days[6].net, 540);
  assert.equal(b.week.days[5].net, lateYesterday ? 1139 : 140);
  assert.equal(b.week.total, lateYesterday ? 1679 : 680);
  assert.equal(b.week.previous_total, 0);

  assert.equal(b.recent_bills.length, 3);
  assert.match(b.recent_bills[0].time, /^\d{2}:\d{2}$/);
  assert.equal(typeof b.recent_bills[0].grand_total, 'number');
  assert.ok(b.recent_bills.every(x => x.items > 0));

  assert.deepEqual([b.expenses.total, b.expenses.cash, b.expenses.count], [500, 500, 1]);
  assert.equal(b.expenses.rows[0].reason, 'Milk');
});

test('alerts: held bills, sold-out items, yesterday not closed', async () => {
  const b = (await ctx.api('GET', '/api/dashboard/overview', { as: 'cashier' })).body;
  assert.equal(b.alerts.pending_bills, 1);
  assert.match(b.alerts.oldest_pending, /^\d{2}:\d{2}$/);
  assert.equal(b.alerts.sold_out, 1);
  assert.deepEqual(b.alerts.sold_out_names, ['Tea']);
  assert.equal(b.alerts.unclosed_day, yesterday);

  await ctx.pool.query(
    `INSERT INTO day_closings (shop_id, business_date, closed_by_name) VALUES (1, CURRENT_DATE - 1, 'manager')`);
  const closed = (await ctx.api('GET', '/api/dashboard/overview', { as: 'cashier' })).body;
  assert.equal(closed.alerts.unclosed_day, null);
});

test('cashiers get counts only: no sales, payments, expenses or voids', async () => {
  const r = await ctx.api('GET', '/api/dashboard/overview', { as: 'cashier' });
  assert.equal(r.status, 200);
  const b = r.body;
  assert.equal(b.money, false);
  assert.deepEqual(b.sales, { bills: 3, items: 6, takeaway_bills: 1, dine_in_bills: 2 });
  assert.equal(b.expenses, undefined);
  assert.deepEqual(Object.keys(b.hourly[0]).sort(), ['bills', 'hour', 'prev_bills']);
  assert.deepEqual(b.top_items[0], { name: 'Coffee', qty: 5 });
  const text = JSON.stringify(b);
  for (const key of ['"net"', '"amount"', '"cash"', '"upi"', '"card"', '"grand_total"', '"total"', '"void_amount"', '"avg_bill"']) {
    assert.ok(!text.includes(key), `cashier response has ${key}`);
  }
});

test('a past day compares whole days; bad or future dates are refused', async () => {
  const r = await ctx.api('GET', `/api/dashboard/overview?date=${yesterday}`, { as: 'manager' });
  assert.equal(r.status, 200);
  assert.equal(r.body.is_today, false);
  assert.equal(r.body.as_of, null);
  assert.equal(r.body.sales.net, lateYesterday ? 1139 : 140);
  assert.equal(r.body.previous.bills, 0);
  assert.equal(r.body.alerts.unclosed_day, null);

  for (const bad of ['2026-02-30', 'yesterday', '2999-01-01']) {
    const x = await ctx.api('GET', `/api/dashboard/overview?date=${bad}`, { as: 'manager' });
    assert.equal(x.status, 400, bad);
    assert.equal(x.body.code, 'INVALID_DATE');
  }
});

test('each shop sees only its own day; sign-in is required', async () => {
  const other = await ctx.api('GET', '/api/dashboard/overview', { as: 'cashier2' });
  assert.equal(other.status, 200);
  assert.equal(other.body.sales.bills, 0);
  assert.equal(other.body.alerts.pending_bills, 0);
  const admin2 = await ctx.api('GET', '/api/dashboard/overview', { as: 'admin', shop: 2 });
  assert.equal(admin2.body.sales.net, 0);
  assert.equal((await ctx.api('GET', '/api/dashboard/overview', { token: null })).status, 401);
});
