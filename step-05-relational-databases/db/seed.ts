// Copies the demo company's sales data into a real company, so a signed-in
// account has something to ask about. Used by scripts/seed-company.ts and by
// the tests.
//
// Every row keeps its IDs: they are unique per company, because org_id is part
// of every key, so the copy can never collide with or point at the demo rows.
import type { Queryable } from "../scripts/migrate-core.ts";

export const DEMO_ORG_ID = "demo";

export type SeedResult = { ok: true; orders: number; lines: number } | { ok: false; reason: string };

/**
 * Copies every demo row into `orgId` in one transaction. Refuses if the company
 * already has sales data, so running it twice changes nothing.
 * Run it with the owner's connection: it writes.
 */
export async function seedCompany(db: Queryable, orgId: string): Promise<SeedResult> {
  if (!orgId || orgId === DEMO_ORG_ID) return { ok: false, reason: "Give a real company's organization ID, not the demo company." };

  await db.query("BEGIN");
  try {
    const existing = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [orgId]);
    if ((existing.rows[0]?.n ?? 0) > 0) {
      await db.query("ROLLBACK");
      return { ok: false, reason: `Company ${orgId} already has sales data, so nothing was copied.` };
    }

    // Parents before children, so every foreign key finds its row.
    await db.query(
      "INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM categories WHERE org_id = $2",
      [orgId, DEMO_ORG_ID],
    );
    await db.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) " +
        "SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2",
      [orgId, DEMO_ORG_ID],
    );
    await db.query(
      "INSERT INTO products (org_id, product_id, sku, name, category_id, list_price) " +
        "SELECT $1, product_id, sku, name, category_id, list_price FROM products WHERE org_id = $2",
      [orgId, DEMO_ORG_ID],
    );
    const orders = await db.query(
      "INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) " +
        "SELECT $1, order_id, order_ref, customer_id, order_date FROM orders WHERE org_id = $2",
      [orgId, DEMO_ORG_ID],
    );
    const lines = await db.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) " +
        "SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2",
      [orgId, DEMO_ORG_ID],
    );
    // The old spreadsheet too, so compare_designs has the "before" to show.
    // row_id is left out: the identity column gives the copies new numbers.
    await db.query(
      "INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, " +
        "product_names, category, unit_price, quantity) " +
        "SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city, product_names, category, " +
        "unit_price, quantity FROM staging.flat_sales WHERE org_id = $2 ORDER BY row_id",
      [orgId, DEMO_ORG_ID],
    );
    await db.query("COMMIT");
    return { ok: true, orders: orders.rowCount ?? 0, lines: lines.rowCount ?? 0 };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
