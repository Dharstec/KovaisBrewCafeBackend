/* ─────────────────────────────────────────────────────────────────────
   Bills: hold (pending), checkout, edit, cancel, void, reprint, lists.

   Status flow
     PENDING ──checkout──▶ COMPLETED ──void──▶ VOID
        └──────cancel───▶ CANCELLED
   Completed bills are never deleted: a mistake is voided with a reason,
   and every change is written to bill_audit.
   ───────────────────────────────────────────────────────────────────── */
const pool = require('../middleware/db');
const { withTransaction } = require('../helpers/tx');
const { asyncHandler, badRequest, notFoundError, conflict, forbidden } = require('../helpers/http');
const { round2, toId, toDate, toText } = require('../helpers/validate');
const { isManager } = require('../middleware/auth');
const svc = require('../services/billing');

/* Admins may back-date a bill (e.g. entering paper bills from yesterday).
   A back-dated bill is stamped at midnight of that day, which receipts
   print as date only. Today, a future date, or no date means "now". */
function resolveBackdate(req) {
  if (req.role_type !== 'Admin' || !req.body.bill_date) return null;
  const d = toDate(String(req.body.bill_date).slice(0, 10));
  if (!d) throw badRequest('INVALID_DATE', 'Invalid bill date');
  return d;
}
const CREATED_AT_SQL = n =>
  `CASE WHEN $${n}::date IS NULL OR $${n}::date >= CURRENT_DATE THEN now() ELSE $${n}::date::timestamp END`;

function requireReason(value, what) {
  const reason = toText(value, 500);
  if (!reason || reason.length < 3) {
    throw badRequest('REASON_REQUIRED', `Give a reason to ${what} (at least 3 characters)`);
  }
  return reason;
}

async function findByLocalId(db, localId, shopId) {
  const { rows } = await db.query(
    `SELECT id, status FROM bills WHERE local_id = $1 AND shop_id = $2`,
    [localId, shopId]
  );
  return rows[0] || null;
}

const isLocalIdClash = err => err && err.code === '23505' && err.constraint === 'bills_local_id_idx';

/* ── Hold a new bill (PENDING) ─────────────────────────────────────── */
exports.createBill = asyncHandler(async (req, res) => {
  const shopId    = req.shop_id;
  const items     = svc.normalizeItems(req.body.items);
  const orderType = svc.normalizeOrderType(req.body.order_type);
  const customer  = toText(req.body.customer_name, 500);
  const localId   = toText(req.body.local_id, 36);
  const backdate  = resolveBackdate(req);

  const create = () => withTransaction(async client => {
    if (localId) {
      const existing = await findByLocalId(client, localId, shopId);
      if (existing) return { replayedId: existing.id };
    }
    await svc.checkProducts(client, shopId, items);
    const subtotal = svc.subtotalOf(items);
    const token    = await svc.nextToken(client, shopId, backdate);

    const { rows } = await client.query(
      `INSERT INTO bills (shop_id, customer_name, status, order_type, token_no, subtotal, grand_total,
                          local_id, created_at, created_by, created_by_name)
       VALUES ($1, $2, 'PENDING', $3, $4, $5, $5, $6, ${CREATED_AT_SQL(7)}, $8, $9)
       RETURNING id`,
      [shopId, customer, orderType, token, subtotal, localId, backdate, req.user_id ?? null, req.user_name ?? null]
    );
    const billId = rows[0].id;
    await svc.replaceItems(client, billId, shopId, items);
    await svc.audit(client, { shopId, billId, action: 'CREATED', details: { subtotal, lines: items.length }, req });
    return { billId };
  });

  let out;
  try {
    out = await create();
  } catch (err) {
    if (!isLocalIdClash(err)) throw err;
    out = { replayedId: (await findByLocalId(pool, localId, shopId)).id };
  }

  const bill = await svc.loadBill(pool, out.billId || out.replayedId, shopId);
  res.json({
    bill_id:     bill.id,
    token_no:    bill.token_no,
    grand_total: bill.grand_total,
    replayed:    !!out.replayedId,
    bill
  });
});

/* ── Update a held bill ────────────────────────────────────────────── */
exports.updateBill = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Pending bill not found');
  const items    = svc.normalizeItems(req.body.items);
  const customer = toText(req.body.customer_name, 500);

  const result = await withTransaction(async client => {
    const bill = await svc.loadBill(client, billId, shopId, { forUpdate: true });
    if (!bill || bill.status !== 'PENDING') throw notFoundError('Pending bill not found');

    const orderType = svc.normalizeOrderType(req.body.order_type, bill.order_type || 'DINE_IN');
    await svc.checkProducts(client, shopId, items);
    const subtotal = svc.subtotalOf(items);

    /* A coupon attached earlier must still qualify for the new total;
       if it no longer does it is quietly removed. */
    let couponCode = null;
    let couponDiscount = 0;
    if (bill.coupon_code) {
      try {
        const r = await svc.resolveCoupon(client, shopId, bill.coupon_code, subtotal);
        couponCode     = r.coupon.code;
        couponDiscount = r.discount;
      } catch (err) {
        if (err.code !== 'INVALID_COUPON') throw err;
      }
    }

    await svc.replaceItems(client, billId, shopId, items);
    await client.query(
      `UPDATE bills
          SET customer_name = $2, order_type = $3, subtotal = $4, grand_total = $4,
              coupon_code = $5, coupon_discount = $6, updated_at = now()
        WHERE id = $1`,
      [billId, customer, orderType, subtotal, couponCode, couponDiscount]
    );
    await svc.audit(client, {
      shopId, billId, action: 'UPDATED',
      details: { before: { subtotal: bill.subtotal, lines: bill.items.length }, after: { subtotal, lines: items.length } },
      req
    });
    return { subtotal, couponDiscount };
  });

  res.json({
    message:         'Bill updated',
    bill_id:         billId,
    grand_total:     result.subtotal,
    coupon_discount: result.couponDiscount
  });
});

/* ── Shared completion step ────────────────────────────────────────── */
async function completeInTx(client, req, bill, items, { couponCode, customer, orderType, backdate }) {
  const shopId   = req.shop_id;
  const subtotal = svc.subtotalOf(items);

  let discount = 0;
  let code = null;
  if (couponCode) {
    const r = await svc.resolveCoupon(client, shopId, couponCode, subtotal, { forUpdate: true });
    discount = r.discount;
    code     = r.coupon.code;
    await client.query(`UPDATE coupons SET used_count = COALESCE(used_count, 0) + 1 WHERE id = $1`, [r.coupon.id]);
  }

  const total = round2(subtotal - discount);
  const pay   = svc.resolvePayment(req.body, total);

  await client.query(
    `UPDATE bills
        SET status = 'COMPLETED',
            customer_name = $2, order_type = $3,
            subtotal = $4, coupon_code = $5, coupon_discount = $6, discount_amount = $6,
            grand_total = $7,
            payment_mode = $8, cash_amount = $9, upi_amount = $10, card_amount = $11, cash_tendered = $12,
            completed_at = now(), completed_by = $13, completed_by_name = $14,
            created_at = CASE WHEN $15::date IS NULL OR $15::date >= CURRENT_DATE
                              THEN created_at ELSE $15::date::timestamp END,
            updated_at = now()
      WHERE id = $1`,
    [bill.id, customer, orderType, subtotal, code, discount, total,
     pay.payment_mode, pay.cash_amount, pay.upi_amount, pay.card_amount, pay.cash_tendered,
     req.user_id ?? null, req.user_name ?? null, backdate]
  );

  await svc.audit(client, {
    shopId, billId: bill.id, action: 'COMPLETED',
    details: { subtotal, coupon: code, discount, total, payment: pay },
    req
  });
}

/* ── Checkout: create-or-update and complete in ONE transaction ─────
   Body: { bill_id? | local_id?, items, customer_name, order_type,
           coupon_code?, payment_mode, cash_amount?, upi_amount?,
           card_amount?, cash_tendered?, bill_date? (admin) }
   Safe to retry: the same local_id (or an already completed bill_id)
   returns the finished bill instead of charging twice.               */
exports.checkout = asyncHandler(async (req, res) => {
  const shopId    = req.shop_id;
  const items     = svc.normalizeItems(req.body.items);
  const customer  = toText(req.body.customer_name, 500);
  const localId   = toText(req.body.local_id, 36);
  const backdate  = resolveBackdate(req);
  const couponIn  = toText(req.body.coupon_code, 30);
  let   billId    = req.body.bill_id != null && req.body.bill_id !== '' ? toId(req.body.bill_id) : null;
  if (req.body.bill_id != null && req.body.bill_id !== '' && !billId) throw notFoundError('Bill not found');

  const run = () => withTransaction(async client => {
    let bill = null;

    if (!billId && localId) {
      const existing = await findByLocalId(client, localId, shopId);
      if (existing) billId = existing.id;
    }

    if (billId) {
      bill = await svc.loadBill(client, billId, shopId, { forUpdate: true });
      if (!bill) throw notFoundError('Bill not found');
      if (bill.status === 'COMPLETED') return { billId, replayed: true };
      if (bill.status !== 'PENDING') {
        throw conflict('BILL_CLOSED', `Bill #${billId} was ${bill.status.toLowerCase()} and cannot be completed`);
      }
    }

    const orderType = svc.normalizeOrderType(req.body.order_type, bill?.order_type || 'DINE_IN');
    await svc.checkProducts(client, shopId, items);

    if (!bill) {
      const token = await svc.nextToken(client, shopId, backdate);
      const { rows } = await client.query(
        `INSERT INTO bills (shop_id, customer_name, status, order_type, token_no, subtotal, grand_total,
                            local_id, created_at, created_by, created_by_name)
         VALUES ($1, $2, 'PENDING', $3, $4, 0, 0, $5, ${CREATED_AT_SQL(6)}, $7, $8)
         RETURNING id`,
        [shopId, customer, orderType, token, localId, backdate, req.user_id ?? null, req.user_name ?? null]
      );
      bill = { id: rows[0].id };
    } else if (!bill.token_no) {
      const token = await svc.nextToken(client, shopId, backdate);
      await client.query(`UPDATE bills SET token_no = $2 WHERE id = $1`, [bill.id, token]);
    }

    await svc.replaceItems(client, bill.id, shopId, items);
    await completeInTx(client, req, bill, items, { couponCode: couponIn, customer, orderType, backdate });
    return { billId: bill.id, replayed: false };
  });

  let out;
  try {
    out = await run();
  } catch (err) {
    if (!isLocalIdClash(err)) throw err;
    // Another request with the same local_id won the race; finish via that bill.
    billId = (await findByLocalId(pool, localId, shopId)).id;
    out = await run();
  }

  const bill = await svc.loadBill(pool, out.billId, shopId);
  res.status(out.replayed ? 200 : 201).json({ success: true, replayed: out.replayed, bill });
});

/* ── Complete a held bill (older clients; same rules as checkout) ──── */
exports.completeBill = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Bill not found');
  const backdate = resolveBackdate(req);

  const result = await withTransaction(async client => {
    const bill = await svc.loadBill(client, billId, shopId, { forUpdate: true });
    if (!bill) throw notFoundError('Bill not found');
    if (bill.status === 'COMPLETED') return { already: true };
    if (bill.status !== 'PENDING') {
      throw conflict('BILL_CLOSED', `Bill #${billId} was ${bill.status.toLowerCase()} and cannot be completed`);
    }
    const items = svc.normalizeItems(bill.items);
    const customer = req.body.customer_name !== undefined ? toText(req.body.customer_name, 500) : bill.customer_name;
    const orderType = svc.normalizeOrderType(req.body.order_type, bill.order_type || 'DINE_IN');
    await completeInTx(client, req, bill, items, { couponCode: bill.coupon_code, customer, orderType, backdate });
    return { already: false };
  });

  const bill = await svc.loadBill(pool, billId, shopId);
  res.json({ message: result.already ? 'Bill already completed' : 'Bill completed', bill });
});

/* ── Cancel a held bill (Admin / Manager, reason recorded) ─────────── */
exports.cancelBill = asyncHandler(async (req, res) => {
  if (!isManager(req)) throw forbidden('Only an admin or manager can cancel a held bill');
  const shopId = req.shop_id;
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Bill not found');
  const reason = req.body && req.body.reason !== undefined
    ? requireReason(req.body.reason, 'cancel this bill')
    : 'No reason given (older app version)';

  await withTransaction(async client => {
    const bill = await svc.loadBill(client, billId, shopId, { forUpdate: true });
    if (!bill) throw notFoundError('Bill not found');
    if (bill.status !== 'PENDING') throw badRequest('NOT_PENDING', 'Only held (pending) bills can be cancelled');

    await client.query(
      `UPDATE bills
          SET status = 'CANCELLED', cancel_reason = $2, cancelled_at = now(),
              cancelled_by = $3, cancelled_by_name = $4, updated_at = now()
        WHERE id = $1`,
      [billId, reason, req.user_id ?? null, req.user_name ?? null]
    );
    await svc.audit(client, {
      shopId, billId, action: 'CANCELLED', reason,
      details: { subtotal: bill.subtotal, items: bill.items }, req
    });
  });

  res.json({ message: 'Bill cancelled', bill_id: billId });
});

/* ── Void a completed bill (Admin / Manager, reason recorded) ──────── */
async function voidInTx(client, req, billId, reason) {
  const shopId = req.shop_id;
  const bill = await svc.loadBill(client, billId, shopId, { forUpdate: true });
  if (!bill) throw notFoundError('Bill not found');
  if (bill.status === 'VOID') throw conflict('ALREADY_VOID', `Bill #${billId} is already void`);
  if (bill.status !== 'COMPLETED') throw badRequest('NOT_COMPLETED', 'Only completed bills can be voided');

  await client.query(
    `UPDATE bills
        SET status = 'VOID', cancel_reason = $2, cancelled_at = now(),
            cancelled_by = $3, cancelled_by_name = $4, updated_at = now()
      WHERE id = $1`,
    [billId, reason, req.user_id ?? null, req.user_name ?? null]
  );
  if (bill.coupon_code) {
    await client.query(
      `UPDATE coupons SET used_count = GREATEST(COALESCE(used_count, 0) - 1, 0)
        WHERE UPPER(code) = UPPER($1) AND shop_id = $2`,
      [bill.coupon_code, shopId]
    );
  }
  await svc.audit(client, { shopId, billId, action: 'VOIDED', reason, details: { bill }, req });
}

exports.voidBill = asyncHandler(async (req, res) => {
  if (!isManager(req)) throw forbidden('Only an admin or manager can void a bill');
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Bill not found');
  const reason = requireReason(req.body && req.body.reason, 'void this bill');

  await withTransaction(client => voidInTx(client, req, billId, reason));
  const bill = await svc.loadBill(pool, billId, req.shop_id);
  res.json({ message: `Bill #${billId} voided`, bill });
});

/* Older clients called DELETE; completed bills are now voided instead. */
exports.deleteCompletedBill = asyncHandler(async (req, res) => {
  if (req.role_type !== 'Admin') throw forbidden('Admin access required');
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Bill not found');
  const reason = toText(req.body && req.body.reason, 500) || 'Deleted from the completed bills screen';

  await withTransaction(client => voidInTx(client, req, billId, reason));
  res.json({ message: `Bill #${billId} voided (kept for audit)`, bill_id: billId });
});

/* ── Edit a completed bill (Admin) ─────────────────────────────────── */
exports.editCompletedBill = asyncHandler(async (req, res) => {
  if (req.role_type !== 'Admin') throw forbidden('Admin access required');
  const shopId = req.shop_id;
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Completed bill not found');
  const items  = svc.normalizeItems(req.body.items);
  const reason = toText(req.body.reason, 500);

  await withTransaction(async client => {
    const before = await svc.loadBill(client, billId, shopId, { forUpdate: true });
    if (!before || before.status !== 'COMPLETED') throw notFoundError('Completed bill not found');

    // Shop membership is checked; prices are the admin's call here.
    const ids = [...new Set(items.filter(i => i.productId).map(i => i.productId))];
    if (ids.length) {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS n FROM products WHERE id = ANY($1::int[]) AND shop_id = $2`, [ids, shopId]);
      if (rows[0].n !== ids.length) throw badRequest('UNKNOWN_PRODUCT', "An item is not on this shop's menu");
    }

    const subtotal = svc.subtotalOf(items);
    // The discount originally given is kept, but never more than the new subtotal.
    const discount = round2(Math.min(Number(before.discount_amount || before.coupon_discount || 0), subtotal));
    const total    = round2(subtotal - discount);

    let payBody;
    if (req.body.payment_mode) {
      payBody = req.body;
    } else if (before.payment_mode && before.payment_mode !== 'SPLIT') {
      payBody = { payment_mode: before.payment_mode };
    } else if (Math.abs(total - Number(before.grand_total)) < 0.01) {
      payBody = { payment_mode: before.payment_mode || 'CASH',
                  cash_amount: before.cash_amount, upi_amount: before.upi_amount, card_amount: before.card_amount };
    } else {
      throw badRequest('PAYMENT_REQUIRED', 'The total changed: enter how the new total was paid');
    }
    const pay = svc.resolvePayment(payBody, total);
    const tendered = pay.cash_tendered ?? (before.cash_tendered != null && before.cash_tendered >= pay.cash_amount && pay.cash_amount > 0
      ? before.cash_tendered : null);

    const customer  = req.body.customer_name !== undefined ? toText(req.body.customer_name, 500) : before.customer_name;
    const orderType = svc.normalizeOrderType(req.body.order_type, before.order_type || 'DINE_IN');

    await svc.replaceItems(client, billId, shopId, items);
    await client.query(
      `UPDATE bills
          SET customer_name = $2, order_type = $3, subtotal = $4,
              discount_amount = $5, coupon_discount = CASE WHEN coupon_code IS NULL THEN coupon_discount ELSE $5 END,
              grand_total = $6, payment_mode = $7, cash_amount = $8, upi_amount = $9, card_amount = $10,
              cash_tendered = $11, updated_at = now()
        WHERE id = $1`,
      [billId, customer, orderType, subtotal, discount, total,
       pay.payment_mode, pay.cash_amount, pay.upi_amount, pay.card_amount, tendered]
    );
    const after = await svc.loadBill(client, billId, shopId);
    await svc.audit(client, { shopId, billId, action: 'EDITED', reason, details: { before, after }, req });
  });

  const bill = await svc.loadBill(pool, billId, shopId);
  res.json({ message: 'Bill updated', bill_id: billId, grand_total: bill.grand_total, bill });
});

/* ── Receipt printed: count it so reprints can say DUPLICATE ───────── */
exports.markPrinted = asyncHandler(async (req, res) => {
  const shopId = req.shop_id;
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Bill not found');

  const printCount = await withTransaction(async client => {
    const { rows } = await client.query(
      `UPDATE bills SET print_count = print_count + 1
        WHERE id = $1 AND shop_id = $2 AND status IN ('COMPLETED', 'VOID')
        RETURNING print_count`,
      [billId, shopId]
    );
    if (!rows.length) throw notFoundError('Completed bill not found');
    const count = rows[0].print_count;
    await svc.audit(client, {
      shopId, billId, action: count > 1 ? 'REPRINTED' : 'PRINTED', details: { print_count: count }, req
    });
    return count;
  });

  res.json({ bill_id: billId, print_count: printCount, duplicate: printCount > 1 });
});

/* ── One bill with its audit trail ─────────────────────────────────── */
exports.getBill = asyncHandler(async (req, res) => {
  const billId = toId(req.params.id);
  if (!billId) throw notFoundError('Bill not found');
  const bill = await svc.loadBill(pool, billId, req.shop_id);
  if (!bill) throw notFoundError('Bill not found');

  const { rows } = await pool.query(
    `SELECT id, action, reason, details, user_name, created_at
       FROM bill_audit WHERE bill_id = $1 AND shop_id = $2 ORDER BY id`,
    [billId, req.shop_id]
  );
  bill.audit = isManager(req) ? rows : rows.map(({ details, ...r }) => r);
  res.json(bill);
});

/* ── Held bills ────────────────────────────────────────────────────── */
exports.pendingBills = asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ${svc.BILL_COLUMNS} FROM bills b
      WHERE b.status = 'PENDING' AND b.shop_id = $1
      ORDER BY b.id DESC
      LIMIT 500`,
    [req.shop_id]
  );
  res.json(await svc.attachItems(pool, rows));
});

/* ── Completed / void / cancelled bills, filtered and paged ────────── */
const LIST_STATUSES = { COMPLETED: ['COMPLETED'], VOID: ['VOID'], CANCELLED: ['CANCELLED'], ALL: ['COMPLETED', 'VOID', 'CANCELLED'] };

exports.completedBills = asyncHandler(async (req, res) => {
  const q        = req.query;
  const pageNo   = Math.max(1, parseInt(q.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(q.limit, 10) || 20));
  const statuses = LIST_STATUSES[String(q.status || 'COMPLETED').toUpperCase()];
  if (!statuses) throw badRequest('INVALID_STATUS', 'status must be COMPLETED, VOID, CANCELLED or ALL');

  const params = [req.shop_id, statuses];
  let where = `WHERE b.shop_id = $1 AND b.status = ANY($2::text[])`;

  const start = toDate(q.start_date);
  const end   = toDate(q.end_date);
  if (start && end) {
    params.push(start, end);
    where += ` AND b.created_at >= $${params.length - 1}::date AND b.created_at < ($${params.length}::date + 1)`;
  }
  const mode = String(q.payment_mode || '').toUpperCase();
  if (mode) {
    if (!svc.PAYMENT_MODES.includes(mode)) throw badRequest('INVALID_PAYMENT', 'Unknown payment mode');
    params.push(mode);
    where += ` AND b.payment_mode = $${params.length}`;
  }
  const orderType = String(q.order_type || '').toUpperCase();
  if (orderType) {
    if (!svc.ORDER_TYPES.includes(orderType)) throw badRequest('INVALID_ORDER_TYPE', 'Unknown order type');
    params.push(orderType);
    where += ` AND b.order_type = $${params.length}`;
  }
  const search = toText(q.search, 100);
  if (search) {
    const asId = /^#?\d+$/.test(search) ? Number(search.replace('#', '')) : null;
    params.push(`%${search.toLowerCase()}%`);
    where += ` AND (LOWER(COALESCE(b.customer_name, '')) LIKE $${params.length}`;
    if (asId && asId <= 2147483647) {
      params.push(asId);
      where += ` OR b.id = $${params.length} OR b.token_no = $${params.length}`;
    }
    where += ')';
  }

  const { rows: bills } = await pool.query(
    `SELECT ${svc.BILL_COLUMNS} FROM bills b ${where}
      ORDER BY b.created_at DESC, b.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, (pageNo - 1) * pageSize]
  );
  await svc.attachItems(pool, bills);

  const { rows: agg } = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN b.status = 'COMPLETED' THEN ${svc.paidBy('CASH', 'b.')} END), 0) AS cash_total,
            COALESCE(SUM(CASE WHEN b.status = 'COMPLETED' THEN ${svc.paidBy('UPI', 'b.')}  END), 0) AS upi_total,
            COALESCE(SUM(CASE WHEN b.status = 'COMPLETED' THEN ${svc.paidBy('CARD', 'b.')} END), 0) AS card_total,
            COALESCE(SUM(CASE WHEN b.status = 'COMPLETED' THEN b.grand_total END), 0)            AS grand_total,
            COALESCE(SUM(CASE WHEN b.status = 'VOID' THEN b.grand_total END), 0)                 AS void_total,
            COUNT(*) FILTER (WHERE b.status = 'VOID')::int                                       AS void_count
       FROM bills b ${where}`,
    params
  );
  const s = agg[0];

  res.json({
    data:       bills,
    total:      s.total,
    page:       pageNo,
    totalPages: Math.ceil(s.total / pageSize),
    summary: {
      cash_total:  Number(s.cash_total),
      upi_total:   Number(s.upi_total),
      card_total:  Number(s.card_total),
      grand_total: Number(s.grand_total),
      void_total:  Number(s.void_total),
      void_count:  s.void_count
    }
  });
});
