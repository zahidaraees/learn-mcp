// The ten business questions: each one a fixed, reviewed, parameterized query.
//
// The model only chooses WHICH question and the dates; it never writes SQL.
// Every query takes the company as $1 (from the verified token), the period as
// $2 and $3, and, for ranked questions, a row limit as $4. Values are always
// passed as parameters, never pasted into the SQL text, so a quote in a name
// can't break a query or change what it does.
import type { ReadOnlyDb } from "../db/client";
import type { AnswerBusinessQuestionOutput, BusinessQuestion, ColumnMeta, Row } from "./schemas";

/**
 * Every question starts from the same set of order lines: this company's, in
 * the period. org_id is in every join condition, so no row from another
 * company can ever join in, even by a matching ID.
 */
const SALES = `
  sales AS (
    SELECT o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.unit_price,
           i.quantity * i.unit_price AS amount
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
  )`;

/** The most rows an unranked question (one row per month, for example) returns. */
const MAX_ROWS = 120;

interface QuestionDef {
  columns: ColumnMeta[];
  /** Ranked questions take $4 (the limit + 1, to tell whether there are more). */
  ranked: boolean;
  sql: string;
  summarize(rows: Row[], period: { from: string; to: string }): string;
}

const money = (value: unknown): string =>
  `PKR ${Number(value ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sum = (rows: Row[], key: string): number => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);
const range = (p: { from: string; to: string }): string => `from ${p.from} to ${p.to}`;

const col = (name: string, label: string, unit: ColumnMeta["unit"]): ColumnMeta => ({ name, label, unit });

export const QUESTIONS: Record<BusinessQuestion, QuestionDef> = {
  monthly_revenue: {
    columns: [col("month", "Month", "month"), col("orders", "Orders", "count"), col("revenue", "Revenue", "PKR")],
    ranked: false,
    sql: `WITH ${SALES}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id) AS orders,
             sum(amount) AS revenue
      FROM sales GROUP BY 1 ORDER BY 1`,
    summarize(rows, period) {
      if (!rows.length) return `No sales ${range(period)}.`;
      const best = rows.reduce((a, b) => (Number(b.revenue) > Number(a.revenue) ? b : a));
      return `Revenue ${range(period)} was ${money(sum(rows, "revenue"))} across ${rows.length} month(s); the best month was ${best.month} with ${money(best.revenue)}.`;
    },
  },

  top_products: {
    columns: [
      col("product", "Product", "text"),
      col("category", "Category", "text"),
      col("units", "Units sold", "count"),
      col("revenue", "Revenue", "PKR"),
    ],
    ranked: true,
    sql: `WITH ${SALES}
      SELECT p.name AS product, c.name AS category, sum(s.quantity) AS units, sum(s.amount) AS revenue
      FROM sales AS s
      JOIN products AS p ON p.org_id = $1 AND p.product_id = s.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      GROUP BY p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
    summarize(rows, period) {
      if (!rows.length) return `No products were sold ${range(period)}.`;
      return `The top product ${range(period)} was ${rows[0]!.product} with ${money(rows[0]!.revenue)} from ${rows[0]!.units} units.`;
    },
  },

  top_customers: {
    columns: [
      col("customer", "Customer", "text"),
      col("city", "City", "text"),
      col("orders", "Orders", "count"),
      col("revenue", "Revenue", "PKR"),
    ],
    ranked: true,
    sql: `WITH ${SALES}
      SELECT cu.name AS customer, cu.city, count(DISTINCT s.order_id) AS orders, sum(s.amount) AS revenue
      FROM sales AS s
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = s.customer_id
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
    summarize(rows, period) {
      if (!rows.length) return `No customers ordered ${range(period)}.`;
      return `The best customer ${range(period)} was ${rows[0]!.customer} (${rows[0]!.city}) with ${money(rows[0]!.revenue)} over ${rows[0]!.orders} order(s).`;
    },
  },

  revenue_by_category: {
    columns: [
      col("category", "Category", "text"),
      col("units", "Units sold", "count"),
      col("revenue", "Revenue", "PKR"),
      col("share_percent", "Share of revenue", "percent"),
    ],
    ranked: false,
    sql: `WITH ${SALES}
      SELECT c.name AS category, sum(s.quantity) AS units, sum(s.amount) AS revenue,
             round(100 * sum(s.amount) / sum(sum(s.amount)) OVER (), 1) AS share_percent
      FROM sales AS s
      JOIN products AS p ON p.org_id = $1 AND p.product_id = s.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      GROUP BY c.name
      ORDER BY revenue DESC, category`,
    summarize(rows, period) {
      if (!rows.length) return `No sales ${range(period)}.`;
      return `${rows[0]!.category} led ${range(period)} with ${money(rows[0]!.revenue)} (${rows[0]!.share_percent}% of revenue).`;
    },
  },

  revenue_by_city: {
    columns: [
      col("city", "City", "text"),
      col("customers", "Customers", "count"),
      col("revenue", "Revenue", "PKR"),
    ],
    ranked: true,
    sql: `WITH ${SALES}
      SELECT cu.city, count(DISTINCT cu.customer_id) AS customers, sum(s.amount) AS revenue
      FROM sales AS s
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = s.customer_id
      GROUP BY cu.city
      ORDER BY revenue DESC, city
      LIMIT $4`,
    summarize(rows, period) {
      if (!rows.length) return `No sales ${range(period)}.`;
      return `${rows[0]!.city} brought in the most ${range(period)}: ${money(rows[0]!.revenue)} from ${rows[0]!.customers} customer(s). Cities are each customer's current city.`;
    },
  },

  average_order_value: {
    columns: [
      col("month", "Month", "month"),
      col("orders", "Orders", "count"),
      col("revenue", "Revenue", "PKR"),
      col("average_order_value", "Average order value", "PKR"),
    ],
    ranked: false,
    sql: `WITH ${SALES}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id) AS orders,
             sum(amount) AS revenue,
             round(sum(amount) / count(DISTINCT order_id), 2) AS average_order_value
      FROM sales GROUP BY 1 ORDER BY 1`,
    summarize(rows, period) {
      const orders = sum(rows, "orders");
      if (!orders) return `No orders ${range(period)}.`;
      return `The average order ${range(period)} was ${money(sum(rows, "revenue") / orders)} over ${orders} orders.`;
    },
  },

  new_customers_by_month: {
    columns: [col("month", "Month", "month"), col("new_customers", "New customers", "count")],
    ranked: false,
    // "New" means the customer's first order EVER falls in the period, not just
    // their first order inside it, so the first-order date looks at all orders.
    sql: `
      WITH firsts AS (
        SELECT customer_id, min(order_date) AS first_order
        FROM orders WHERE org_id = $1 GROUP BY customer_id
      )
      SELECT to_char(date_trunc('month', first_order), 'YYYY-MM') AS month, count(*) AS new_customers
      FROM firsts
      WHERE first_order BETWEEN $2::date AND $3::date
      GROUP BY 1 ORDER BY 1`,
    summarize(rows, period) {
      return `${sum(rows, "new_customers")} customer(s) placed their first order ${range(period)}.`;
    },
  },

  repeat_customer_rate: {
    columns: [
      col("customers", "Customers who ordered", "count"),
      col("repeat_customers", "Ordered more than once", "count"),
      col("repeat_rate_percent", "Repeat rate", "percent"),
    ],
    ranked: false,
    sql: `WITH ${SALES},
      per_customer AS (SELECT customer_id, count(DISTINCT order_id) AS orders FROM sales GROUP BY customer_id)
      SELECT count(*) AS customers,
             count(*) FILTER (WHERE orders > 1) AS repeat_customers,
             coalesce(round(100.0 * count(*) FILTER (WHERE orders > 1) / nullif(count(*), 0), 1), 0) AS repeat_rate_percent
      FROM per_customer`,
    summarize(rows, period) {
      const row = rows[0];
      if (!row || !Number(row.customers)) return `No customers ordered ${range(period)}.`;
      return `${row.repeat_customers} of ${row.customers} customers (${row.repeat_rate_percent}%) ordered more than once ${range(period)}.`;
    },
  },

  slow_moving_products: {
    columns: [
      col("product", "Product", "text"),
      col("category", "Category", "text"),
      col("units", "Units sold", "count"),
      col("revenue", "Revenue", "PKR"),
      col("last_sold", "Last sold in period", "date"),
    ],
    ranked: true,
    // LEFT JOIN from products, so a product with no sales at all shows 0, not nothing.
    sql: `WITH ${SALES}
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(s.quantity), 0) AS units,
             coalesce(sum(s.amount), 0) AS revenue,
             to_char(max(s.order_date), 'YYYY-MM-DD') AS last_sold
      FROM products AS p
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN sales AS s ON s.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY units, revenue, product
      LIMIT $4`,
    summarize(rows, period) {
      if (!rows.length) return "The company has no products yet.";
      return `The slowest product ${range(period)} was ${rows[0]!.product} with ${rows[0]!.units} unit(s) sold.`;
    },
  },

  sold_vs_list_price: {
    columns: [
      col("product", "Product", "text"),
      col("list_price", "Today's list price", "PKR"),
      col("lowest_sold_price", "Lowest price sold at", "PKR"),
      col("highest_sold_price", "Highest price sold at", "PKR"),
      col("lines_at_other_price", "Lines at another price", "count"),
      col("lines", "All lines", "count"),
    ],
    ranked: true,
    // This is why order_items keeps unit_price: the sales stay at the price they
    // were made at, even after the catalog price changes.
    sql: `WITH ${SALES}
      SELECT p.name AS product, p.list_price,
             min(s.unit_price) AS lowest_sold_price, max(s.unit_price) AS highest_sold_price,
             count(*) FILTER (WHERE s.unit_price <> p.list_price) AS lines_at_other_price,
             count(*) AS lines
      FROM sales AS s
      JOIN products AS p ON p.org_id = $1 AND p.product_id = s.product_id
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(*) FILTER (WHERE s.unit_price <> p.list_price) > 0
      ORDER BY lines_at_other_price DESC, product
      LIMIT $4`,
    summarize(rows, period) {
      if (!rows.length) return `Every sale ${range(period)} was at today's list price.`;
      return (
        `${rows.length} product(s) sold at a price other than today's list price ${range(period)}, ` +
        `such as ${rows[0]!.product} (list ${money(rows[0]!.list_price)}, sold from ${money(rows[0]!.lowest_sold_price)}). ` +
        `Each sale keeps the price it was made at.`
      );
    },
  },
};

/** Answers one question for one company. `orgId` comes from the verified identity only. */
export async function answerQuestion(
  db: ReadOnlyDb,
  orgId: string,
  input: { question: BusinessQuestion; from?: string | undefined; to?: string | undefined; limit: number },
): Promise<AnswerBusinessQuestionOutput> {
  const def = QUESTIONS[input.question];

  // Fill in any missing date from the company's own first and last sale.
  const bounds = await db.query<{ first: string | null; last: string | null }>(
    "SELECT to_char(min(order_date), 'YYYY-MM-DD') AS first, to_char(max(order_date), 'YYYY-MM-DD') AS last FROM orders WHERE org_id = $1",
    [orgId],
  );
  const { first, last } = bounds.rows[0] ?? { first: null, last: null };
  if (!first || !last) {
    return {
      question: input.question,
      period: null,
      columns: def.columns,
      rows: [],
      rowCount: 0,
      truncated: false,
      summary:
        "This company has no sales data yet. An admin can load the sample data with the seed script (npm run db:seed) described in NOTES.md.",
    };
  }
  const period = { from: input.from ?? first, to: input.to ?? last };

  const params: unknown[] = [orgId, period.from, period.to];
  // Ask for one row more than the limit, to know whether there are more.
  const cap = def.ranked ? input.limit : MAX_ROWS;
  if (def.ranked) params.push(cap + 1);
  const { rows } = await db.query<Row>(def.sql, params);

  const truncated = rows.length > cap;
  const kept = rows.slice(0, cap);
  return {
    question: input.question,
    period,
    columns: def.columns,
    rows: kept,
    rowCount: kept.length,
    truncated,
    summary: def.summarize(kept, period),
  };
}
