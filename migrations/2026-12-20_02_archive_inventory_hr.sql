-- =====================================================================
-- 2026-12-20_02_archive_inventory_hr
--
-- Retires these modules from the live schema:
--   Stock / inventory (stock items, entries, batches, counts, logs,
--   recipes), Targets, Attendance, Advance, Salary, Employees.
--
-- Nothing is deleted. Each table is moved, with its rows, indexes,
-- sequences and constraints, into the "archive" schema, and the stock
-- columns on products are copied to archive.products_stock_fields
-- before they are dropped. The data stays available for the next
-- inventory phase and for reporting.
--
-- Apply AFTER the new backend is deployed: the previous backend still
-- reads these tables.
--
-- To undo:
--   ALTER TABLE archive.<table> SET SCHEMA public;            -- each table
--   ALTER TABLE products ADD COLUMN stock_item_id integer REFERENCES stock_items(id),
--                        ADD COLUMN track_stock boolean DEFAULT false,
--                        ADD COLUMN current_qty numeric(10,2) DEFAULT 0,
--                        ADD COLUMN min_qty numeric(10,2) DEFAULT 0;
--   UPDATE products p SET stock_item_id = a.stock_item_id, track_stock = a.track_stock,
--                         current_qty = a.current_qty, min_qty = a.min_qty
--     FROM archive.products_stock_fields a WHERE a.product_id = p.id;
--   DELETE FROM schema_migrations WHERE name = '2026-12-20_02_archive_inventory_hr';
-- =====================================================================

CREATE SCHEMA IF NOT EXISTS archive;

DO $$
DECLARE
  t text;
  retired text[] := ARRAY[
    -- stock / inventory
    'product_recipes', 'stock_logs', 'stock_batches', 'stock_counts',
    'stock_entries', 'stock_items',
    -- targets
    'target_items', 'targets',
    -- people: attendance, advance, salary, employees
    'attendance', 'employee_advance', 'salary_payments', 'salary_records',
    'employees'
  ];
BEGIN
  FOREACH t IN ARRAY retired LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      IF to_regclass(format('archive.%I', t)) IS NOT NULL THEN
        RAISE EXCEPTION 'archive.% already exists; move or rename it before re-running', t;
      END IF;
      EXECUTE format('ALTER TABLE public.%I SET SCHEMA archive', t);
    END IF;
  END LOOP;
END $$;

-- Keep a copy of the per-product stock settings, then drop the columns.
DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY column_name)
    INTO cols
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name   = 'products'
     AND column_name IN ('stock_item_id', 'track_stock', 'current_qty', 'min_qty');

  IF cols IS NOT NULL THEN
    IF to_regclass('archive.products_stock_fields') IS NOT NULL THEN
      RAISE EXCEPTION 'archive.products_stock_fields already exists; move or rename it before re-running';
    END IF;
    EXECUTE format(
      'CREATE TABLE archive.products_stock_fields AS
         SELECT id AS product_id, shop_id, %s, now() AS archived_at
           FROM public.products',
      cols);
  END IF;
END $$;

ALTER TABLE products DROP COLUMN IF EXISTS stock_item_id;
ALTER TABLE products DROP COLUMN IF EXISTS track_stock;
ALTER TABLE products DROP COLUMN IF EXISTS current_qty;
ALTER TABLE products DROP COLUMN IF EXISTS min_qty;
