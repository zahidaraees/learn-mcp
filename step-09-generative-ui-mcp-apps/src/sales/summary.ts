// get_sales_summary: totals by month, product, customer or category, small
// enough for the model's context however many orders there are.
//
// The same starting set of order lines as answer_business_question (questions.ts):
// this company's lines in the period, with org_id in every join. The top groups
// come back one per row; everything else is folded into one "others" line.
//
// The grouping is chosen from a fixed map in this file, never from text the
// model sent, so the SQL is always one of four reviewed queries.
import type { TenantDb } from "../db/tenant";
import type { GetSalesSummaryInput, GetSalesSummaryOutput, SummaryGroup } from "./order-schemas";

const SALES = `
  sales AS (
    SELECT o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.quantity * i.unit_price AS amount
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
  )`;

/** For each grouping: the key and label, the joins they need, and how groups are ranked. */
const GROUPS: Record<SummaryGroup, { key: string; label: string; joins: string; rank: string }> = {
  month: {
    key: "to_char(date_trunc('month', s.order_date), 'YYYY-MM')",
    label: "to_char(date_trunc('month', s.order_date), 'YYYY-MM')",
    joins: "",
    // The latest months are kept; the result is then shown in date order.
    rank: "key DESC",
  },
  product: {
    key: "p.product_id::text",
    label: "p.name",
    joins: "JOIN products AS p ON p.org_id = $1 AND p.product_id = s.product_id",
    rank: "revenue DESC, label",
  },
  customer: {
    key: "c.customer_id::text",
    label: "c.name",
    joins: "JOIN customers AS c ON c.org_id = $1 AND c.customer_id = s.customer_id",
    rank: "revenue DESC, label",
  },
  category: {
    key: "cat.category_id::text",
    label: "cat.name",
    joins:
      "JOIN products AS p ON p.org_id = $1 AND p.product_id = s.product_id " +
      "JOIN categories AS cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id",
    rank: "revenue DESC, label",
  },
};

interface GroupRow extends Record<string, unknown> {
  key: string;
  label: string;
  orders: number;
  units: number;
  revenue: number;
  rn: number;
}

export async function salesSummary(db: TenantDb, input: GetSalesSummaryInput): Promise<GetSalesSummaryOutput> {
  // Missing dates default to the company's own first and last sale.
  const bounds = await db.query<{ first: string | null; last: string | null }>(
    "SELECT min(order_date) AS first, max(order_date) AS last FROM orders WHERE org_id = $1",
    [db.orgId],
  );
  const { first, last } = bounds.rows[0] ?? { first: null, last: null };
  const empty = { orders: 0, units: 0, revenue: 0, averageOrderValue: 0 };
  if (!first || !last) {
    return { groupBy: input.groupBy, period: null, currency: "PKR", groups: [], others: null, totals: empty };
  }
  const period = { from: input.from ?? first, to: input.to ?? last };
  const g = GROUPS[input.groupBy];

  const grouped = await db.query<GroupRow>(
    `WITH ${SALES},
     grouped AS (
       SELECT ${g.key} AS key, ${g.label} AS label,
              count(DISTINCT s.order_id)::int AS orders, sum(s.quantity)::int AS units, sum(s.amount) AS revenue
       FROM sales AS s ${g.joins}
       GROUP BY 1, 2
     )
     SELECT key, label, orders, units, revenue, row_number() OVER (ORDER BY ${g.rank})::int AS rn
     FROM grouped`,
    [db.orgId, period.from, period.to],
  );

  const totals = await db.query<{ orders: number; units: number; revenue: number }>(
    `WITH ${SALES}
     SELECT count(DISTINCT order_id)::int AS orders, coalesce(sum(quantity), 0)::int AS units, coalesce(sum(amount), 0) AS revenue
     FROM sales`,
    [db.orgId, period.from, period.to],
  );

  const kept = grouped.rows.filter((r) => r.rn <= input.top);
  const rest = grouped.rows.filter((r) => r.rn > input.top);
  if (input.groupBy === "month") kept.sort((a, b) => a.key.localeCompare(b.key));
  const t = totals.rows[0] ?? { orders: 0, units: 0, revenue: 0 };

  return {
    groupBy: input.groupBy,
    period,
    currency: "PKR",
    groups: kept.map((r) => ({ key: r.key, label: r.label, orders: r.orders, units: r.units, revenue: r.revenue })),
    others: rest.length
      ? {
          groups: rest.length,
          units: rest.reduce((n, r) => n + r.units, 0),
          revenue: Math.round(rest.reduce((n, r) => n + r.revenue, 0) * 100) / 100,
        }
      : null,
    totals: { ...t, averageOrderValue: t.orders ? Math.round((t.revenue / t.orders) * 100) / 100 : 0 },
  };
}
