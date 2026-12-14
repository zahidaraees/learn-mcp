// list_customers and list_products: paged lookups, so the model can find the
// IDs that list_orders filters on and create_order needs.
//
// Keyset paging on (name, id): names are unique per company for products, and
// the ID breaks any tie for customers. Search terms are escaped before ILIKE,
// so a % or _ typed by a user matches itself instead of everything.
import type { TenantDb } from "../db/tenant";
import { decodeCursor, encodeCursor, likePattern } from "./cursor";
import type { ListCustomersInput, ListProductsInput } from "./order-schemas";

interface CustomerRow extends Record<string, unknown> {
  customer_id: number;
  name: string;
  email: string;
  city: string;
}

export async function listCustomers(db: TenantDb, input: ListCustomersInput) {
  const filters = { search: input.search };
  const after = input.cursor ? decodeCursor("list_customers", filters, input.cursor, ["string", "number"]) : null;
  const { rows } = await db.query<CustomerRow>(
    `SELECT customer_id, name, email, city
     FROM customers
     WHERE org_id = $1
       AND ($2::text IS NULL OR name ILIKE $2 ESCAPE '\\' OR email ILIKE $2 ESCAPE '\\' OR city ILIKE $2 ESCAPE '\\')
       AND ($3::text IS NULL OR (name, customer_id) > ($3::text, $4::bigint))
     ORDER BY name, customer_id
     LIMIT $5`,
    [db.orgId, input.search ? likePattern(input.search) : null, after?.[0] ?? null, after?.[1] ?? null, input.limit + 1],
  );
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    customers: page.map((r) => ({ customerId: r.customer_id, name: r.name, email: r.email, city: r.city })),
    nextCursor: rows.length > input.limit && last ? encodeCursor("list_customers", filters, [last.name, last.customer_id]) : null,
  };
}

interface ProductRow extends Record<string, unknown> {
  product_id: number;
  sku: string;
  name: string;
  category: string;
  list_price: number;
}

export async function listProducts(db: TenantDb, input: ListProductsInput) {
  const filters = { search: input.search };
  const after = input.cursor ? decodeCursor("list_products", filters, input.cursor, ["string", "number"]) : null;
  const { rows } = await db.query<ProductRow>(
    `SELECT p.product_id, p.sku, p.name, c.name AS category, p.list_price
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND ($2::text IS NULL OR p.name ILIKE $2 ESCAPE '\\' OR p.sku ILIKE $2 ESCAPE '\\' OR c.name ILIKE $2 ESCAPE '\\')
       AND ($3::text IS NULL OR (p.name, p.product_id) > ($3::text, $4::bigint))
     ORDER BY p.name, p.product_id
     LIMIT $5`,
    [db.orgId, input.search ? likePattern(input.search) : null, after?.[0] ?? null, after?.[1] ?? null, input.limit + 1],
  );
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    products: page.map((r) => ({ productId: r.product_id, sku: r.sku, name: r.name, category: r.category, listPrice: r.list_price })),
    nextCursor: rows.length > input.limit && last ? encodeCursor("list_products", filters, [last.name, last.product_id]) : null,
  };
}
