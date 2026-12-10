-- 0006: who recorded an order, when, and a key that makes retries safe.
--
-- Step 6 adds create_order. Three columns support it:
-- - created_by: the Better Auth user ID of the person whose AI app recorded the
--   order. NULL for the history imported from the spreadsheet in 0004.
-- - created_at: when the row was written (not the sale date, which is order_date).
-- - idempotency_key: an optional key the caller sends with create_order. A model
--   that retries after a timeout sends the same key, and gets the order that was
--   already recorded instead of a duplicate.
--
-- The key is unique per company, not globally: the company is part of every key
-- (book lesson 19.7), so one company's key can never collide with another's.

ALTER TABLE orders
  ADD COLUMN created_by      text        NULL CHECK (length(created_by) BETWEEN 1 AND 128),
  ADD COLUMN created_at      timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN idempotency_key text        NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,64}$');

ALTER TABLE orders ADD CONSTRAINT orders_idempotency_key_uq UNIQUE (org_id, idempotency_key);

COMMENT ON COLUMN orders.created_by IS 'The user who recorded the order through create_order (Better Auth user ID). NULL for imported history.';
COMMENT ON COLUMN orders.created_at IS 'When this row was written. The date of the sale is order_date.';
COMMENT ON COLUMN orders.idempotency_key IS 'Optional key from create_order, unique within the company, so a retried call returns the same order.';
