/* Checkout, holds, coupons, voids, reprints: the money paths. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startTestApp } = require('./helpers/testApp');

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx.stop(); });

const coffee = (qty = 1, price = 100) => ({ productId: 1, name: 'Coffee', price, qty });
const tea    = (qty = 1) => ({ productId: 2, name: 'Tea', price: 40, qty });

async function checkout(body, as = 'cashier') {
  return ctx.api('POST', '/api/bills/checkout', { as, body: { local_id: randomUUID(), ...body } });
}

test('cash checkout: server computes totals, change and a daily token', async () => {
  const r = await checkout({ items: [coffee(2), tea()], payment_mode: 'CASH', cash_tendered: 500, order_type: 'TAKEAWAY', customer_name: 'Asha' });
  assert.equal(r.status, 201);
  const b = r.body.bill;
  assert.equal(b.status, 'COMPLETED');
  assert.equal(b.subtotal, 240);
  assert.equal(b.grand_total, 240);
  assert.equal(b.cash_amount, 240);
  assert.equal(b.cash_tendered, 500);
  assert.equal(b.order_type, 'TAKEAWAY');
  assert.equal(b.completed_by_name, 'cashier');
  assert.ok(b.token_no >= 1);
  assert.equal(b.items.length, 2);

  const next = await checkout({ items: [tea()], payment_mode: 'UPI' });
  assert.equal(next.body.bill.token_no, b.token_no + 1);
});

test('retrying the same checkout (same local_id) never charges twice', async () => {
  const body = { local_id: randomUUID(), items: [coffee()], payment_mode: 'CASH' };
  const first  = await ctx.api('POST', '/api/bills/checkout', { body });
  const second = await ctx.api('POST', '/api/bills/checkout', { body });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.replayed, true);
  assert.equal(second.body.bill.id, first.body.bill.id);
  const { rows } = await ctx.pool.query(`SELECT COUNT(*)::int AS n FROM bills WHERE local_id = $1`, [body.local_id]);
  assert.equal(rows[0].n, 1);
});

test('a tampered price is refused with the current menu price', async () => {
  const r = await checkout({ items: [coffee(1, 1)], payment_mode: 'CASH' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'PRICE_CHANGED');
  assert.deepEqual(r.body.details.items, [{ productId: 1, name: 'Coffee', price: 100 }]);
});

test('manual-price items and add-on lines take the entered price', async () => {
  const r = await checkout({
    items: [{ productId: 3, name: 'Custom Cake', price: 650, qty: 1 }, { productId: null, name: 'Extra shot', price: 30, qty: 2 }],
    payment_mode: 'CARD' });
  assert.equal(r.status, 201);
  assert.equal(r.body.bill.grand_total, 710);
  assert.equal(r.body.bill.card_amount, 710);
});

test('items from another shop, bad quantities and bad payments are rejected', async () => {
  assert.equal((await checkout({ items: [{ productId: 4, name: 'Brownie', price: 90, qty: 1 }], payment_mode: 'CASH' })).status, 400);
  assert.equal((await checkout({ items: [coffee(0)], payment_mode: 'CASH' })).status, 400);
  assert.equal((await checkout({ items: [coffee(1.5)], payment_mode: 'CASH' })).status, 400);
  assert.equal((await checkout({ items: [coffee()], payment_mode: 'BITCOIN' })).status, 400);
  assert.equal((await checkout({ items: [coffee()], payment_mode: 'CASH', cash_tendered: 50 })).status, 400);
});

test('split payment must add up to the total', async () => {
  const bad = await checkout({ items: [coffee()], payment_mode: 'SPLIT', cash_amount: 50, upi_amount: 40 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /add up/);
  const ok = await checkout({ items: [coffee()], payment_mode: 'SPLIT', cash_amount: 60, upi_amount: 30, card_amount: 10 });
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.bill.cash_amount, ok.body.bill.upi_amount, ok.body.bill.card_amount], [60, 30, 10]);
});

test('coupon preview, then checkout applies it and counts the use', async () => {
  const preview = await ctx.api('POST', '/api/coupons/preview', { body: { code: 'save10', subtotal: 1000 } });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.discount, 50); // 10% capped at 50
  assert.equal(preview.body.payable, 950);

  const r = await checkout({ items: [coffee(10)], coupon_code: 'save10', payment_mode: 'UPI' });
  assert.equal(r.status, 201);
  assert.equal(r.body.bill.coupon_code, 'SAVE10');
  assert.equal(r.body.bill.discount_amount, 50);
  assert.equal(r.body.bill.grand_total, 950);

  const low = await ctx.api('POST', '/api/coupons/preview', { body: { code: 'SAVE10', subtotal: 40 } });
  assert.equal(low.status, 400);
  const expired = await ctx.api('POST', '/api/coupons/preview', { body: { code: 'OLD5', subtotal: 400 } });
  assert.equal(expired.status, 400);
  assert.match(expired.body.message, /expired/);
});

test('usage limit is enforced; voiding the bill gives the use back', async () => {
  const first = await checkout({ items: [coffee()], coupon_code: 'ONCE20', payment_mode: 'CASH' });
  assert.equal(first.status, 201);
  assert.equal(first.body.bill.grand_total, 80);
  const second = await checkout({ items: [coffee()], coupon_code: 'ONCE20', payment_mode: 'CASH' });
  assert.equal(second.status, 400);
  assert.match(second.body.message, /usage limit/);

  const v = await ctx.api('POST', `/api/bills/${first.body.bill.id}/void`, { as: 'manager', body: { reason: 'Customer returned order' } });
  assert.equal(v.status, 200);
  const third = await checkout({ items: [coffee()], coupon_code: 'ONCE20', payment_mode: 'CASH' });
  assert.equal(third.status, 201);
});

test('void: manager only, reason required, recorded in the audit trail', async () => {
  const sale = await checkout({ items: [tea(2)], payment_mode: 'CASH' });
  const id = sale.body.bill.id;

  assert.equal((await ctx.api('POST', `/api/bills/${id}/void`, { as: 'cashier', body: { reason: 'oops oops' } })).status, 403);
  assert.equal((await ctx.api('POST', `/api/bills/${id}/void`, { as: 'manager', body: { reason: '' } })).status, 400);
  const ok = await ctx.api('POST', `/api/bills/${id}/void`, { as: 'manager', body: { reason: 'Wrong items punched' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.bill.status, 'VOID');
  assert.equal(ok.body.bill.cancel_reason, 'Wrong items punched');
  assert.equal(ok.body.bill.cancelled_by_name, 'manager');
  assert.equal((await ctx.api('POST', `/api/bills/${id}/void`, { as: 'manager', body: { reason: 'again again' } })).status, 409);

  const detail = await ctx.api('GET', `/api/bills/${id}`, { as: 'manager' });
  assert.deepEqual(detail.body.audit.map(a => a.action), ['COMPLETED', 'VOIDED']);
});

test('older clients deleting a completed bill now void it instead', async () => {
  const sale = await checkout({ items: [tea()], payment_mode: 'CASH' });
  const r = await ctx.api('DELETE', `/api/bills/completed/${sale.body.bill.id}`, { as: 'admin' });
  assert.equal(r.status, 200);
  const { rows } = await ctx.pool.query(`SELECT status FROM bills WHERE id = $1`, [sale.body.bill.id]);
  assert.equal(rows[0].status, 'VOID');
});

test('first print is the original, later prints are duplicates', async () => {
  const sale = await checkout({ items: [tea()], payment_mode: 'CASH' });
  const id = sale.body.bill.id;
  const p1 = await ctx.api('POST', `/api/bills/${id}/print`);
  const p2 = await ctx.api('POST', `/api/bills/${id}/print`);
  assert.deepEqual([p1.body.duplicate, p2.body.duplicate], [false, true]);
  assert.equal(p2.body.print_count, 2);
});

test('hold → edit → checkout keeps the token; cancelling a hold needs a manager', async () => {
  const held = await ctx.api('POST', '/api/bills', { body: { items: [tea()], customer_name: 'Table 4', order_type: 'DINE_IN' } });
  assert.equal(held.status, 200);
  const id = held.body.bill_id;
  const token = held.body.token_no;
  assert.ok(token);

  const upd = await ctx.api('PUT', `/api/bills/${id}`, { body: { items: [tea(3)], customer_name: 'Table 4' } });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.grand_total, 120);

  const done = await ctx.api('POST', '/api/bills/checkout', {
    body: { bill_id: id, items: [tea(3), coffee()], payment_mode: 'UPI', customer_name: 'Table 4' } });
  assert.equal(done.status, 201);
  assert.equal(done.body.bill.id, id);
  assert.equal(done.body.bill.token_no, token);
  assert.equal(done.body.bill.grand_total, 220);

  const again = await ctx.api('POST', '/api/bills/checkout', { body: { bill_id: id, items: [tea()], payment_mode: 'UPI' } });
  assert.equal(again.body.replayed, true, 'completing a completed bill is a no-op');
  assert.equal(again.body.bill.grand_total, 220);

  const hold2 = await ctx.api('POST', '/api/bills', { body: { items: [tea()] } });
  assert.equal((await ctx.api('POST', `/api/bill/cancel/${hold2.body.bill_id}`, { as: 'cashier', body: { reason: 'Left' } })).status, 403);
  const cancel = await ctx.api('POST', `/api/bill/cancel/${hold2.body.bill_id}`, { as: 'manager', body: { reason: 'Customer left' } });
  assert.equal(cancel.status, 200);
});

test('admin edits a completed bill: totals recomputed, discount kept, audited', async () => {
  const sale = await checkout({ items: [coffee(10)], coupon_code: 'SAVE10', payment_mode: 'CASH' });
  const id = sale.body.bill.id;
  assert.equal(sale.body.bill.grand_total, 950);

  assert.equal((await ctx.api('PUT', `/api/bills/completed/${id}`, { as: 'cashier', body: { items: [coffee(1)] } })).status, 403);
  const r = await ctx.api('PUT', `/api/bills/completed/${id}`, { as: 'admin', body: { items: [coffee(8)], reason: 'Two coffees not served' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.bill.subtotal, 800);
  assert.equal(r.body.bill.discount_amount, 50);
  assert.equal(r.body.bill.grand_total, 750);
  assert.equal(r.body.bill.cash_amount, 750);

  const detail = await ctx.api('GET', `/api/bills/${id}`, { as: 'admin' });
  const edit = detail.body.audit.find(a => a.action === 'EDITED');
  assert.equal(edit.reason, 'Two coffees not served');
  assert.equal(edit.details.before.grand_total, 950);
  assert.equal(edit.details.after.grand_total, 750);
});

test('completed list filters by status and totals by payment mode', async () => {
  const voids = await ctx.api('GET', '/api/completed?status=VOID&limit=50');
  assert.equal(voids.status, 200);
  assert.ok(voids.body.data.length >= 2);
  assert.ok(voids.body.data.every(b => b.status === 'VOID'));

  const all = await ctx.api('GET', '/api/completed?limit=200');
  const s = all.body.summary;
  assert.equal(Math.round((s.cash_total + s.upi_total + s.card_total) * 100), Math.round(s.grand_total * 100));
  assert.ok(all.body.data.every(b => Array.isArray(b.items)));
});

test('legacy two-step flow (hold, then complete) still works', async () => {
  const held = await ctx.api('POST', '/api/bills', { body: { items: [coffee()], local_id: randomUUID() } });
  const applied = await ctx.api('POST', `/api/apply/${held.body.bill_id}`, { body: { coupon_code: 'SAVE10' } });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.coupon_discount, 10);
  const done = await ctx.api('POST', `/api/bill/complete/${held.body.bill_id}`, { body: { payment_mode: 'CASH' } });
  assert.equal(done.status, 200);
  assert.equal(done.body.bill.grand_total, 90);
});
