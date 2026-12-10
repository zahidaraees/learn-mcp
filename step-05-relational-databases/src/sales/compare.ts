// compare_designs: the same question asked of the old spreadsheet
// (staging.flat_sales) and of the normalized tables, side by side, so the model
// can show what normalization fixed with this company's own data.
//
// Like every tool here, it runs fixed SQL with the company as $1.
import type { ReadOnlyDb } from "../db/client";
import type { Comparison, CompareDesignsOutput, Row } from "./schemas";

const SHOW = 20;
type Difference = CompareDesignsOutput["differences"][number];
type Anomaly = CompareDesignsOutput["anomalies"][number];

const money = (value: unknown): string =>
  `PKR ${Number(value ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Splits the spreadsheet's multi-value cells into one row per product, as a careful reader of the flat table would. */
const FLAT_LINES = `
  flat_lines AS (
    SELECT f.row_id, f.order_ref, f.customer_email, f.customer_name, f.customer_city,
           trim(item.product_name) AS product_name, trim(item.category) AS category,
           trim(item.unit_price) AS unit_price, trim(item.quantity) AS quantity,
           f.product_names LIKE '%;%' AS from_multi_value_cell
    FROM staging.flat_sales AS f
    CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ';'), string_to_array(f.category, ';'),
                              string_to_array(f.unit_price, ';'), string_to_array(f.quantity, ';'))
      AS item(product_name, category, unit_price, quantity)
    WHERE f.org_id = $1
  )`;

const result = (rows: Row[]) => ({ rows: rows.slice(0, SHOW), rowCount: rows.length });

type Runner = (db: ReadOnlyDb, orgId: string) => Promise<Omit<CompareDesignsOutput, "question">>;

const customerCities: Runner = async (db, orgId) => {
  const flat = await db.query<{ customer: string; email: string; city: string; rows: number; last_seen: string }>(
    `WITH multi AS (
       SELECT lower(customer_email) AS email FROM staging.flat_sales
       WHERE org_id = $1 GROUP BY 1 HAVING count(DISTINCT customer_city) > 1
     )
     SELECT min(f.customer_name) AS customer, lower(f.customer_email) AS email, f.customer_city AS city,
            count(*) AS rows, max(f.order_date) AS last_seen
     FROM staging.flat_sales AS f JOIN multi AS m ON m.email = lower(f.customer_email)
     WHERE f.org_id = $1
     GROUP BY lower(f.customer_email), f.customer_city
     ORDER BY customer, rows DESC`,
    [orgId],
  );
  const emails = [...new Set(flat.rows.map((r) => r.email))];
  const normalized = await db.query<{ customer: string; email: string; city: string }>(
    "SELECT name AS customer, email, city FROM customers WHERE org_id = $1 AND email = ANY($2::text[]) ORDER BY name",
    [orgId, emails],
  );

  const differences: Difference[] = normalized.rows.map((c) => ({
    key: c.customer,
    flatValue: flat.rows
      .filter((r) => r.email === c.email)
      .map((r) => `${r.city} (${r.rows} rows)`)
      .join(", "),
    normalizedValue: c.city,
    note: "The spreadsheet repeats the city on every row, so a move updated only some rows. customers stores it once.",
  }));
  const first = differences[0];
  const anomalies: Anomaly[] = [
    {
      kind: "update",
      description: "Changing a customer's city means editing every row that repeats it; miss one and the data contradicts itself.",
      example: first ? `${first.key}: ${first.flatValue}.` : "No customer in this company's spreadsheet has two cities.",
    },
  ];
  return {
    flat: result(flat.rows),
    normalized: result(normalized.rows),
    differences,
    anomalies,
    explanation:
      "In 3NF the city depends on the customer, so it lives once in customers and every order points at the customer by key. " +
      "When the spreadsheet disagreed with itself, the migration kept the city on the customer's most recent order.",
  };
};

const productPrices: Runner = async (db, orgId) => {
  const flat = await db.query<{ product: string; price: string; lines: number; first_sold: string; last_sold: string }>(
    `WITH ${FLAT_LINES},
       priced AS (
         SELECT l.product_name, l.unit_price, f.order_date
         FROM flat_lines AS l JOIN staging.flat_sales AS f ON f.org_id = $1 AND f.row_id = l.row_id
       ),
       multi AS (SELECT product_name FROM priced GROUP BY 1 HAVING count(DISTINCT unit_price) > 1)
     SELECT p.product_name AS product, p.unit_price AS price, count(*) AS lines,
            min(p.order_date) AS first_sold, max(p.order_date) AS last_sold
     FROM priced AS p JOIN multi USING (product_name)
     GROUP BY p.product_name, p.unit_price
     ORDER BY product, first_sold`,
    [orgId],
  );
  const products = [...new Set(flat.rows.map((r) => r.product))];
  const normalized = await db.query<{ product: string; list_price: number; sold_at: number; lines: number }>(
    `SELECT p.name AS product, p.list_price, i.unit_price AS sold_at, count(*) AS lines
     FROM products AS p
     JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
     WHERE p.org_id = $1 AND p.name = ANY($2::text[])
     GROUP BY p.name, p.list_price, i.unit_price
     ORDER BY product, sold_at`,
    [orgId, products],
  );

  const differences: Difference[] = products.map((product) => {
    const listPrice = normalized.rows.find((r) => r.product === product)?.list_price;
    return {
      key: product,
      flatValue: flat.rows
        .filter((r) => r.product === product)
        .map((r) => `${money(r.price)} (${r.lines} lines, ${r.first_sold} to ${r.last_sold})`)
        .join(", "),
      normalizedValue: `list price ${money(listPrice)} in products; each order line keeps the price it sold at`,
      note: "The spreadsheet can't say which price is the catalog price now. The normalized design stores today's price once and the sale price per line.",
    };
  });
  return {
    flat: result(flat.rows),
    normalized: result(normalized.rows),
    differences,
    anomalies: [
      {
        kind: "update",
        description:
          "In the spreadsheet a price change has no single place to go: edit every row and you rewrite past sales, edit none and there is no current price.",
        example: differences[0] ? `${differences[0].key}: ${differences[0].flatValue}.` : "No product changed price.",
      },
    ],
    explanation:
      "products.list_price is today's price, stored once. order_items.unit_price is a copy kept on purpose: the price charged on the day, " +
      "so a catalog change never alters an old invoice.",
  };
};

const categoryNames: Runner = async (db, orgId) => {
  const flat = await db.query<{ category: string; lines: number; products: number }>(
    `WITH ${FLAT_LINES}
     SELECT category, count(*) AS lines, count(DISTINCT product_name) AS products
     FROM flat_lines GROUP BY category ORDER BY category`,
    [orgId],
  );
  const normalized = await db.query<{ category: string; products: number }>(
    `SELECT c.name AS category, count(p.product_id) AS products
     FROM categories AS c LEFT JOIN products AS p ON p.org_id = c.org_id AND p.category_id = c.category_id
     WHERE c.org_id = $1 GROUP BY c.name ORDER BY c.name`,
    [orgId],
  );
  const known = new Set(normalized.rows.map((r) => r.category));
  const differences: Difference[] = flat.rows
    .filter((r) => !known.has(r.category))
    .map((r) => ({
      key: r.category,
      flatValue: `"${r.category}" typed on ${r.lines} line(s)`,
      normalizedValue: "not a category: those products point at the correctly spelled category",
      note: "Free text typed on every row can be misspelled. A categories table plus a foreign key only allows names that exist.",
    }));
  return {
    flat: result(flat.rows),
    normalized: result(normalized.rows),
    differences,
    anomalies: [
      {
        kind: "update",
        description: "The category name is retyped on every row, so it can be spelled two ways and reports split one category in two.",
        example: differences[0] ? differences[0].flatValue : "No misspelled categories in this company's spreadsheet.",
      },
      {
        kind: "insert",
        description: "The spreadsheet can't record a new category, or a product, until something in it is sold.",
        example: "A new category with no sales has no row to live on in flat_sales; in categories it is one INSERT.",
      },
    ],
    explanation: "Each category name is stored once in categories, and products point at it by key, so a misspelling can't creep in.",
  };
};

const revenueByCustomer: Runner = async (db, orgId) => {
  // The "simple spreadsheet total" a person would write: group by the name and
  // city columns, and skip the rows whose cells hold lists, because
  // '2; 3' * '850.00; 220.00' can't be multiplied.
  const flat = await db.query<{ customer: string; city: string; revenue: number; skipped_rows: number }>(
    `SELECT customer_name AS customer, customer_city AS city,
            coalesce(sum(quantity::int * unit_price::numeric) FILTER (WHERE product_names NOT LIKE '%;%'), 0) AS revenue,
            count(*) FILTER (WHERE product_names LIKE '%;%') AS skipped_rows
     FROM staging.flat_sales WHERE org_id = $1
     GROUP BY customer_name, customer_city
     ORDER BY customer, city`,
    [orgId],
  );
  const normalized = await db.query<{ customer: string; city: string; revenue: number }>(
    `SELECT c.name AS customer, c.city, sum(i.quantity * i.unit_price) AS revenue
     FROM customers AS c
     JOIN orders AS o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
     JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE c.org_id = $1
     GROUP BY c.customer_id, c.name, c.city
     ORDER BY customer`,
    [orgId],
  );

  const differences: Difference[] = [];
  for (const n of normalized.rows) {
    const parts = flat.rows.filter((f) => f.customer === n.customer);
    const flatTotal = parts.reduce((t, p) => t + Number(p.revenue), 0);
    const skipped = parts.reduce((t, p) => t + Number(p.skipped_rows), 0);
    if (parts.length > 1 || Math.abs(flatTotal - Number(n.revenue)) > 0.005) {
      const reasons = [
        parts.length > 1 ? `split across ${parts.length} cities` : null,
        skipped ? `${skipped} row(s) with several products in one cell left out` : null,
      ].filter(Boolean);
      differences.push({
        key: n.customer,
        flatValue: parts.map((p) => `${p.city}: ${money(p.revenue)}`).join(", "),
        normalizedValue: `${n.city}: ${money(n.revenue)}`,
        note: `The spreadsheet total is wrong: ${reasons.join("; ")}.`,
      });
    }
  }
  const multi = differences.find((d) => d.note.includes("one cell"));
  const split = differences.find((d) => d.note.includes("cities"));
  return {
    flat: result(flat.rows),
    normalized: result(normalized.rows),
    differences,
    anomalies: [
      {
        kind: "multi_value_cell",
        description: "Rows with several products in one cell can't be totalled, so a simple sum leaves them out (a 1NF problem).",
        example: multi ? `${multi.key}: ${multi.flatValue} in the spreadsheet, ${multi.normalizedValue} normalized.` : "None.",
      },
      {
        kind: "update",
        description: "A customer typed with two cities becomes two customers in any report grouped by name and city.",
        example: split ? `${split.key}: ${split.flatValue}.` : "None.",
      },
    ],
    explanation:
      "Normalized, each customer is one row and each order line one row with a numeric quantity and price, so the total per customer is one exact SUM.",
  };
};

const orderLineCount: Runner = async (db, orgId) => {
  const flat = await db.query<{ spreadsheet_rows: number; rows_with_lists: number; order_lines_inside: number }>(
    `WITH ${FLAT_LINES}
     SELECT count(DISTINCT row_id) AS spreadsheet_rows,
            count(DISTINCT row_id) FILTER (WHERE from_multi_value_cell) AS rows_with_lists,
            count(*) AS order_lines_inside
     FROM flat_lines`,
    [orgId],
  );
  const normalized = await db.query<{ orders: number; order_lines: number; products: number; customers: number }>(
    `SELECT (SELECT count(*) FROM orders WHERE org_id = $1) AS orders,
            (SELECT count(*) FROM order_items WHERE org_id = $1) AS order_lines,
            (SELECT count(*) FROM products WHERE org_id = $1) AS products,
            (SELECT count(*) FROM customers WHERE org_id = $1) AS customers`,
    [orgId],
  );
  // The delete anomaly: products that appear on only one spreadsheet line.
  const onlyOnce = await db.query<{ product: string; order_ref: string }>(
    `WITH ${FLAT_LINES}
     SELECT product_name AS product, min(order_ref) AS order_ref
     FROM flat_lines GROUP BY product_name HAVING count(*) = 1 ORDER BY product_name`,
    [orgId],
  );

  const f = flat.rows[0];
  const n = normalized.rows[0];
  const differences: Difference[] = [];
  if (f && n && Number(f.spreadsheet_rows) !== Number(n.order_lines)) {
    differences.push({
      key: "order lines",
      flatValue: `${f.spreadsheet_rows} rows, but ${f.order_lines_inside} order lines once the ${f.rows_with_lists} rows with lists are split`,
      normalizedValue: `${n.order_lines} rows in order_items`,
      note: "Counting spreadsheet rows undercounts sales, because some rows hide several order lines.",
    });
  }
  const rare = onlyOnce.rows[0];
  return {
    flat: result(flat.rows),
    normalized: result(normalized.rows),
    differences,
    anomalies: [
      {
        kind: "multi_value_cell",
        description: "A row that holds several products counts as one row but is really several order lines.",
        example: f ? `${f.rows_with_lists} spreadsheet rows hold lists of products.` : "None.",
      },
      {
        kind: "delete",
        description: "Deleting the only row that mentions a product also deletes the only record that the product exists.",
        example: rare
          ? `${rare.product} appears on one line only (${rare.order_ref}). Delete that line in the spreadsheet and the product is gone; in products it stays.`
          : "Every product appears on more than one line.",
      },
      {
        kind: "insert",
        description: "A new customer or product can't be added to the spreadsheet until they have an order.",
        example: "A customer who signs up today has no row in flat_sales until they buy; in customers they are one INSERT.",
      },
    ],
    explanation:
      "Normalized, orders, order_items, products and customers are separate tables, so each thing exists on its own and each order line is one row.",
  };
};

const RUNNERS: Record<Comparison, Runner> = {
  customer_cities: customerCities,
  product_prices: productPrices,
  category_names: categoryNames,
  revenue_by_customer: revenueByCustomer,
  order_line_count: orderLineCount,
};

export async function compareDesigns(db: ReadOnlyDb, orgId: string, question: Comparison): Promise<CompareDesignsOutput> {
  return { question, ...(await RUNNERS[question](db, orgId)) };
}
