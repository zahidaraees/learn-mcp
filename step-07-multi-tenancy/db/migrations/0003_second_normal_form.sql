-- 0003: second normal form (2NF).
--
-- The rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
--
-- What breaks it in staging.sales_lines_1nf, whose key is
-- (org_id, order_ref, product_name):
-- - order_date, customer_name, customer_email and customer_city depend only on
--   order_ref (part of the key): they are facts about the ORDER;
-- - category depends only on product_name (the other part): a fact about the
--   PRODUCT.
-- Only quantity and unit_price depend on the whole key: how many of this
-- product, at what price, on this order.
--
-- The fix: one table per thing the facts describe. unit_price stays on the
-- line (see 0004 for why it is a copy we keep on purpose).

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

COMMENT ON TABLE staging.orders_2nf IS
  '2NF: one row per order. Still breaks 3NF: customer_name and customer_city depend on customer_email, not on the order.';

-- Every line of one order carries the same order facts, so any line will do.
-- DISTINCT ON keeps the first line of each order, chosen by row order.
INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_ref)
  org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_lines_1nf
ORDER BY org_id, order_ref, source_row_id;

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

COMMENT ON TABLE staging.products_2nf IS
  '2NF: one row per product with its category, taken from its most recent sale.';

-- A product's category is typed on every line, so it can disagree with itself
-- (the "Stationary" misspelling). Take the one on the product's latest sale;
-- 0004 also corrects the known misspelling explicitly.
INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT DISTINCT ON (org_id, product_name)
  org_id, product_name, category
FROM staging.sales_lines_1nf
ORDER BY org_id, product_name, order_date DESC, source_row_id DESC;

CREATE TABLE staging.lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(12,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

COMMENT ON TABLE staging.lines_2nf IS
  '2NF: one row per order line, holding only the facts that depend on the whole key.';

INSERT INTO staging.lines_2nf (org_id, order_ref, product_name, unit_price, quantity)
SELECT org_id, order_ref, product_name, unit_price, quantity
FROM staging.sales_lines_1nf;
