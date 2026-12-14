// Orders: list_orders (filtered, paged), get_order (one order) and create_order
// (one transaction that writes the order and all its lines, or nothing).
//
// Every query takes the company as $1 from the verified identity and filters on
// org_id itself, and every join matches org_id too. Row-level security filters
// the same rows again (db/migrations/0009), so a query that forgot its org_id
// filter still couldn't see another company's rows; test/query-check.test.ts
// runs these queries with row-level security bypassed to catch that forgotten
// filter anyway.
import type { TenantDb } from "../db/tenant";
import { decodeCursor, encodeCursor } from "./cursor";
import { notFound, ToolInputError } from "./errors";
import {
  todayUtc,
  type CreateOrderInput,
  type CreateOrderOutput,
  type ListOrdersInput,
  type ListOrdersOutput,
  type OrderDetail,
} from "./order-schemas";

const TOOL_LIST = "list_orders";

/** The filters a list_orders page was asked for, in the shape its cursor hashes. */
function listFilters(input: ListOrdersInput) {
  return { from: input.from, to: input.to, customerId: input.customerId, productId: input.productId };
}

// $2..$5 are the filters (NULL means "not filtered"). Shared by the page and the totals.
const ORDER_FILTERS = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
  AND ($4::bigint IS NULL OR o.customer_id = $4::bigint)
  AND ($5::bigint IS NULL OR EXISTS (
        SELECT 1 FROM order_items AS f
        WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5::bigint))`;

interface OrderRow extends Record<string, unknown> {
  order_id: number;
  order_ref: string;
  order_date: string;
  customer_id: number;
  customer_name: string;
  customer_city: string;
  item_count: number;
  total: number;
}

export async function listOrders(db: TenantDb, input: ListOrdersInput): Promise<ListOrdersOutput> {
  const filters = listFilters(input);
  // The cursor is the last row's (order_date, order_id); the next page starts after it.
  const after = input.cursor ? decodeCursor(TOOL_LIST, filters, input.cursor, ["string", "number"]) : null;
  const base = [db.orgId, input.from ?? null, input.to ?? null, input.customerId ?? null, input.productId ?? null];

  const page = await db.query<OrderRow>(
    `SELECT o.order_id, o.order_ref, o.order_date, c.customer_id, c.name AS customer_name, c.city AS customer_city,
            count(i.product_id)::int AS item_count,
            coalesce(sum(i.quantity * i.unit_price), 0) AS total
     FROM orders AS o
     JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE ${ORDER_FILTERS}
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
     GROUP BY o.org_id, o.order_id, c.customer_id, c.name, c.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,
    // One row more than the limit, to know whether there is a next page.
    [...base, after?.[0] ?? null, after?.[1] ?? null, input.limit + 1],
  );

  const totals = await db.query<{ orders: number; revenue: number }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity * i.unit_price), 0) AS revenue
     FROM orders AS o
     LEFT JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE ${ORDER_FILTERS}`,
    base,
  );

  const rows = page.rows.slice(0, input.limit);
  const last = rows.at(-1);
  const hasMore = page.rows.length > input.limit;
  return {
    orders: rows.map((r) => ({
      orderId: r.order_id,
      orderRef: r.order_ref,
      orderDate: r.order_date,
      customer: { customerId: r.customer_id, name: r.customer_name, city: r.customer_city },
      itemCount: r.item_count,
      total: r.total,
    })),
    nextCursor: hasMore && last ? encodeCursor(TOOL_LIST, filters, [last.order_date, last.order_id]) : null,
    matching: { orders: totals.rows[0]?.orders ?? 0, revenue: totals.rows[0]?.revenue ?? 0 },
    filters: {
      from: input.from ?? null,
      to: input.to ?? null,
      customerId: input.customerId ?? null,
      productId: input.productId ?? null,
    },
  };
}

// --- one order -------------------------------------------------------------------------------

interface HeaderRow extends Record<string, unknown> {
  order_id: number;
  order_ref: string;
  order_date: string;
  created_at: string;
  created_by: string | null;
  customer_id: number;
  customer_name: string;
  customer_email: string;
  customer_city: string;
}

interface LineRow extends Record<string, unknown> {
  product_id: number;
  sku: string;
  name: string;
  quantity: number;
  unit_price: number;
}

/** One order with its lines, found by order ID or order number. null when this company has no such order. */
async function readOrder(db: TenantDb, by: { orderId: number } | { orderRef: string }): Promise<OrderDetail | null> {
  const header = await db.query<HeaderRow>(
    `SELECT o.order_id, o.order_ref, o.order_date, o.created_at, o.created_by,
            c.customer_id, c.name AS customer_name, c.email AS customer_email, c.city AS customer_city
     FROM orders AS o
     JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND ${"orderId" in by ? "o.order_id = $2::bigint" : "o.order_ref = $2"}`,
    [db.orgId, "orderId" in by ? by.orderId : by.orderRef],
  );
  const h = header.rows[0];
  if (!h) return null;

  const lines = await db.query<LineRow>(
    `SELECT i.product_id, p.sku, p.name, i.quantity, i.unit_price
     FROM order_items AS i
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2
     ORDER BY p.name`,
    [db.orgId, h.order_id],
  );
  const items = lines.rows.map((l) => ({
    productId: l.product_id,
    sku: l.sku,
    name: l.name,
    quantity: l.quantity,
    unitPrice: l.unit_price,
    lineTotal: round2(l.quantity * l.unit_price),
  }));
  return {
    orderId: h.order_id,
    orderRef: h.order_ref,
    orderDate: h.order_date,
    customer: { customerId: h.customer_id, name: h.customer_name, email: h.customer_email, city: h.customer_city },
    items,
    total: round2(items.reduce((sum, i) => sum + i.lineTotal, 0)),
    // Imported history has no recorder; only orders made by create_order show when they were recorded.
    recordedAt: h.created_by ? h.created_at : null,
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export async function getOrder(db: TenantDb, orderRef: string): Promise<{ order: OrderDetail }> {
  const order = await readOrder(db, { orderRef });
  // Missing and "another company's" look exactly the same (errors.ts).
  if (!order) throw notFound("order", [orderRef]);
  return { order };
}

// --- create_order ------------------------------------------------------------------------------

/**
 * Records one order and all its lines. Must run inside forTenant(..., { mode: "write" }):
 * every statement below is in that one transaction, so if any of them fails,
 * nothing is saved: no order header without lines (practice question 5).
 */
export async function createOrder(db: TenantDb, userId: string, input: CreateOrderInput): Promise<CreateOrderOutput> {
  // 1. A retry with the same key gets the order already recorded.
  if (input.idempotencyKey) {
    const earlier = await db.query<{ order_id: number }>(
      "SELECT order_id FROM orders WHERE org_id = $1 AND idempotency_key = $2",
      [db.orgId, input.idempotencyKey],
    );
    const id = earlier.rows[0]?.order_id;
    if (id !== undefined) {
      const order = await readOrder(db, { orderId: id });
      if (order) return { order, created: false };
    }
  }

  // 2. The customer must be this company's. Row-level security hides other
  //    companies' customers, so theirs and a made-up ID get the same answer.
  const customer = await db.query("SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $2", [db.orgId, input.customerId]);
  if (customer.rows.length === 0) throw notFound("customer", [input.customerId]);

  // 3. Every product must be this company's, and the same answer for any that isn't.
  const productIds = input.items.map((i) => i.productId);
  const found = await db.query<{ product_id: number }>(
    "SELECT product_id FROM products WHERE org_id = $1 AND product_id = ANY($2::bigint[])",
    [db.orgId, productIds],
  );
  const known = new Set(found.rows.map((r) => r.product_id));
  const missing = productIds.filter((id) => !known.has(id));
  if (missing.length > 0) throw notFound("product", missing);

  // 4. Take the next order ID, so the order number can be built from it.
  const next = await db.query<{ id: number }>("SELECT nextval(pg_get_serial_sequence('orders', 'order_id')) AS id");
  const orderId = next.rows[0]!.id;
  const orderDate = input.orderDate ?? todayUtc();
  const orderRef = `SO-${orderDate.slice(0, 4)}-${String(orderId).padStart(4, "0")}`;

  // 5. The header. org_id and created_by come from the verified identity; the
  //    policy's WITH CHECK refuses the row if org_id isn't the transaction's company.
  await db.query(
    `INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date, created_by, idempotency_key)
     VALUES ($1, $2, $3, $4, $5::date, $6, $7)`,
    [db.orgId, orderId, orderRef, input.customerId, orderDate, userId, input.idempotencyKey ?? null],
  );

  // 6. All lines in one statement. unit_price is COPIED from today's list price
  //    in the same statement, as designed in step 5: the price charged is a fact
  //    about this sale, so a later catalog change never rewrites it.
  await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, line.product_id, line.quantity, p.list_price
     FROM unnest($3::bigint[], $4::int[]) AS line(product_id, quantity)
     JOIN products AS p ON p.org_id = $1 AND p.product_id = line.product_id`,
    [db.orgId, orderId, productIds, input.items.map((i) => i.quantity)],
  );

  const order = await readOrder(db, { orderId });
  if (!order || order.items.length !== input.items.length) {
    // Unreachable unless a product vanished mid-transaction; throwing rolls everything back.
    throw new ToolInputError("The order couldn't be recorded completely, so nothing was saved. Try again.");
  }
  return { order, created: true };
}
