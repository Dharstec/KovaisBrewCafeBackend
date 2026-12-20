-- =====================================================================
-- 2026-12-20_01_pos_core
--
-- POS core upgrade:
--   * bills: order type (dine-in / takeaway), daily token number, stored
--     subtotal, card payments, cash tendered, who created / completed it,
--     cancel / void reason, reprint counter
--   * bill_counters: per-shop, per-day token sequence
--   * bill_audit:    append-only trail of every change made to a bill
--   * day_closings:  end-of-day cash reconciliation (Z report)
--   * shops:         receipt settings (title, phone, GSTIN, FSSAI, footer)
--   * products:      "available today" switch for sold-out items
--   * spent:         payment_mode column the expense screen already sends
--   * users:         shop_id nullable (admins are not tied to one shop);
--                    token_version, so a password change, role change or
--                    deleted account ends that user's open sessions
--   * categories / coupons: unique per shop instead of across all shops
--
-- Additive and backward compatible: the previous backend keeps working
-- after this runs, so apply it BEFORE deploying the new backend.
-- Every statement is guarded, so re-running it is harmless.
-- =====================================================================

-- ── Bills ────────────────────────────────────────────────────────────
ALTER TABLE bills
  ADD COLUMN IF NOT EXISTS order_type        varchar(20) NOT NULL DEFAULT 'DINE_IN',
  ADD COLUMN IF NOT EXISTS token_no          integer,
  ADD COLUMN IF NOT EXISTS subtotal          numeric(10,2),
  ADD COLUMN IF NOT EXISTS card_amount       numeric(10,2),
  ADD COLUMN IF NOT EXISTS cash_tendered     numeric(10,2),
  ADD COLUMN IF NOT EXISTS created_by        integer,
  ADD COLUMN IF NOT EXISTS created_by_name   varchar(255),
  ADD COLUMN IF NOT EXISTS completed_by      integer,
  ADD COLUMN IF NOT EXISTS completed_by_name varchar(255),
  ADD COLUMN IF NOT EXISTS completed_at      timestamp without time zone,
  ADD COLUMN IF NOT EXISTS cancel_reason     text,
  ADD COLUMN IF NOT EXISTS cancelled_by      integer,
  ADD COLUMN IF NOT EXISTS cancelled_by_name varchar(255),
  ADD COLUMN IF NOT EXISTS cancelled_at      timestamp without time zone,
  ADD COLUMN IF NOT EXISTS print_count       integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at        timestamp without time zone;

-- Subtotal = sum of the bill's lines. Older rows never stored it.
UPDATE bills b
   SET subtotal = s.total
  FROM (SELECT bill_id, SUM(price * qty) AS total FROM bill_items GROUP BY bill_id) s
 WHERE s.bill_id = b.id
   AND b.subtotal IS NULL;

UPDATE bills
   SET subtotal = COALESCE(grand_total, 0) + COALESCE(discount_amount, 0)
 WHERE subtotal IS NULL;

CREATE INDEX IF NOT EXISTS idx_bills_shop_status_created
    ON bills (shop_id, status, created_at);

-- ── Daily token numbers ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bill_counters (
  shop_id       integer NOT NULL REFERENCES shops(id),
  business_date date    NOT NULL,
  last_token    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, business_date)
);

-- ── Bill audit trail ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bill_audit (
  id         bigserial PRIMARY KEY,
  shop_id    integer NOT NULL REFERENCES shops(id),
  bill_id    integer REFERENCES bills(id) ON DELETE SET NULL,
  action     varchar(20) NOT NULL,
  reason     text,
  details    jsonb,
  user_id    integer,
  user_name  varchar(255),
  created_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bill_audit_bill         ON bill_audit (bill_id);
CREATE INDEX IF NOT EXISTS idx_bill_audit_shop_created ON bill_audit (shop_id, created_at);

-- ── Day-end closing (Z report) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS day_closings (
  id             serial PRIMARY KEY,
  shop_id        integer NOT NULL REFERENCES shops(id),
  business_date  date    NOT NULL,
  opening_cash   numeric(10,2) NOT NULL DEFAULT 0,
  cash_sales     numeric(10,2) NOT NULL DEFAULT 0,
  cash_expenses  numeric(10,2) NOT NULL DEFAULT 0,
  expected_cash  numeric(10,2) NOT NULL DEFAULT 0,
  counted_cash   numeric(10,2) NOT NULL DEFAULT 0,
  variance       numeric(10,2) NOT NULL DEFAULT 0,
  total_sales    numeric(10,2) NOT NULL DEFAULT 0,
  total_bills    integer       NOT NULL DEFAULT 0,
  summary        jsonb         NOT NULL DEFAULT '{}'::jsonb,
  notes          text,
  closed_by      integer,
  closed_by_name varchar(255),
  closed_at      timestamp without time zone NOT NULL DEFAULT now(),
  updated_at     timestamp without time zone,
  CONSTRAINT day_closings_shop_date_key UNIQUE (shop_id, business_date)
);

-- ── Receipt settings per shop ────────────────────────────────────────
ALTER TABLE shops
  ADD COLUMN IF NOT EXISTS receipt_title  varchar(150),
  ADD COLUMN IF NOT EXISTS phone          varchar(30),
  ADD COLUMN IF NOT EXISTS gstin          varchar(20),
  ADD COLUMN IF NOT EXISTS fssai_no       varchar(20),
  ADD COLUMN IF NOT EXISTS receipt_footer text,
  ADD COLUMN IF NOT EXISTS receipt_social varchar(100),
  ADD COLUMN IF NOT EXISTS updated_at     timestamp with time zone;

-- Carry over what the receipt template printed until now, so receipts look
-- the same after the upgrade. Each shop can change these under Settings.
UPDATE shops SET receipt_title  = 'KOVAI''S BREW CAFÉ'      WHERE receipt_title  IS NULL;
UPDATE shops SET phone          = '+91 63690 46081'         WHERE phone          IS NULL;
UPDATE shops SET receipt_footer = 'Thank you! Visit again'  WHERE receipt_footer IS NULL;
UPDATE shops SET receipt_social = '@kovaisbrewcafe'         WHERE receipt_social IS NULL;

-- ── Products ─────────────────────────────────────────────────────────
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_available boolean NOT NULL DEFAULT true;

-- Unit columns are no longer filled in by the application.
ALTER TABLE products ALTER COLUMN base_unit  SET DEFAULT 'pcs';
ALTER TABLE products ALTER COLUMN unit_label SET DEFAULT 'pcs';

-- ── Expenses ─────────────────────────────────────────────────────────
ALTER TABLE spent ADD COLUMN IF NOT EXISTS payment_mode varchar(20) NOT NULL DEFAULT 'CASH';

-- ── Users ────────────────────────────────────────────────────────────
-- Admins have no shop (NULL = every shop).
ALTER TABLE users ALTER COLUMN shop_id DROP NOT NULL;
-- Bumped on password / role / shop change; tokens carrying an older value
-- are refused, which signs that user out everywhere.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version integer NOT NULL DEFAULT 0;

-- ── Categories and coupons: unique per shop, not globally ────────────
-- A second outlet could not create a "Beverages" category or reuse a
-- coupon code because the original UNIQUE constraints spanned all shops.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass AS tbl, c.conname
      FROM pg_constraint c
     WHERE c.contype = 'u'
       AND ( (c.conrelid = 'public.categories'::regclass
              AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute
                                     WHERE attrelid = 'public.categories'::regclass
                                       AND attname = 'name')]::int2[])
          OR (c.conrelid = 'public.coupons'::regclass
              AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute
                                     WHERE attrelid = 'public.coupons'::regclass
                                       AND attname = 'code')]::int2[]) )
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uix_categories_shop_name ON categories (shop_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS uix_coupons_shop_code    ON coupons    (shop_id, code);
