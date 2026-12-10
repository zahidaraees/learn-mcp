-- 0002: first normal form (1NF).
--
-- The rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: a few rows hold several products in
-- one cell, such as product_names = 'Stapler; Staples Box', with matching lists
-- in category, unit_price and quantity ('850.00; 220.00', '2; 3'). You can't
-- total a quantity of '2; 3', join on 'Stapler; Staples Box', or check either
-- value with a constraint.
--
-- The fix: split every list into one row per product, keeping the values in
-- step (the first product goes with the first price and the first quantity),
-- and give each column a real type. The key of a 1NF order line is
-- (org_id, order_ref, product_name): one line per product per order.

CREATE TABLE staging.sales_lines_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  product_name   text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(12,2) NOT NULL,
  quantity       integer       NOT NULL,
  source_row_id  bigint        NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name)
);

COMMENT ON TABLE staging.sales_lines_1nf IS
  '1NF: the spreadsheet with one value per cell. Still repeats customer and product facts on every line.';

-- unnest() with several arrays walks them side by side, so the n-th product
-- is paired with the n-th category, price and quantity of the same row.
INSERT INTO staging.sales_lines_1nf
  (org_id, order_ref, product_name, order_date, customer_name, customer_email, customer_city,
   category, unit_price, quantity, source_row_id)
SELECT
  f.org_id,
  f.order_ref,
  trim(item.product_name),
  f.order_date::date,
  trim(f.customer_name),
  lower(trim(f.customer_email)),
  trim(f.customer_city),
  trim(item.category),
  trim(item.unit_price)::numeric(12,2),
  trim(item.quantity)::integer,
  f.row_id
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_names, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item(product_name, category, unit_price, quantity);
