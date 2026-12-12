// Two signed-in companies, A and B, for the data matrix and the query check.
//
// Both get copies of the demo data, so they have the SAME IDs (customer 1,
// order 1, product 1...): a query that matches on an ID without the company
// would find the other company's row. Then each gets marker values that exist
// in that company only, and B gets rows whose IDs exist ONLY in B, so "not
// found" can be compared between "B's row" and "nobody's row".
import { withOwnerDb, newSeededUser } from "./db";
import type { TestUser } from "./helpers";

type McpClient = Awaited<ReturnType<typeof newSeededUser>>["client"];

export interface Company {
  user: TestUser;
  client: McpClient;
  orgId: string;
  /** A customer name that only this company has. */
  marker: string;
}

/** IDs and references that exist only in company B. */
export const B_ONLY = { customerId: 900_001, productId: 900_001, orderId: 900_001, orderRef: "SO-ONLY-IN-B" } as const;
/** IDs and references that exist in no company. */
export const NOBODY = { customerId: 900_009, productId: 900_009, orderRef: "SO-NOBODY-HAS" } as const;

export async function twoCompanies(): Promise<{ a: Company; b: Company }> {
  const [sa, sb] = await Promise.all([newSeededUser("matrix-a"), newSeededUser("matrix-b")]);
  const a = { user: sa.user, client: sa.client, orgId: sa.user.personalOrgId, marker: `MARKER-A-${sa.user.personalOrgId.slice(0, 8)}` };
  const b = { user: sb.user, client: sb.client, orgId: sb.user.personalOrgId, marker: `MARKER-B-${sb.user.personalOrgId.slice(0, 8)}` };

  // The owner writes the markers. It sets the company like any other script.
  await withOwnerDb(async (db) => {
    for (const c of [a, b]) {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [c.orgId]);
      // The best customer gets the marker name, so it shows in lists and in every ranking.
      await db.query(
        `UPDATE customers SET name = $2 WHERE org_id = $1 AND customer_id = (
           SELECT o.customer_id FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1 GROUP BY o.customer_id ORDER BY sum(i.quantity * i.unit_price) DESC LIMIT 1)`,
        [c.orgId, c.marker],
      );
      await db.query("UPDATE products SET name = $2 WHERE org_id = $1 AND product_id = 1", [c.orgId, `${c.marker} product`]);
      await db.query("UPDATE staging.flat_sales SET customer_name = $2 WHERE org_id = $1 AND row_id = (SELECT min(row_id) FROM staging.flat_sales WHERE org_id = $1)", [c.orgId, c.marker]);
      // Step 07: a tenants row (shared tier, written out) and settings, so every business table has rows of both.
      await db.query("INSERT INTO tenants (org_id, tier) VALUES ($1, 'shared')", [c.orgId]);
      await db.query(
        "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, $2, $3, $4, $5)",
        c === a ? [c.orgId, "PKR", 7, 100000, c.user.id] : [c.orgId, "AED", 1, 424242.42, c.user.id],
      );
      // Step 08: a policy document with one passage, so the new tables have rows of both too.
      // The embedding is any 1,024 numbers: these tests check visibility, not similarity.
      await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', $2, $3)", [
        c.orgId,
        `${c.marker} discounts`,
        c.user.id,
      ]);
      await db.query(
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'discounts', 1, $2, array_fill(0.1::real, ARRAY[1024])::vector)",
        [c.orgId, `${c.marker}: the most a salesperson may discount is ${c === a ? 10 : 15} percent.`],
      );
      await db.query("COMMIT");
    }
    // Rows that only B has.
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    await db.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, 'Quetta')", [
      b.orgId,
      B_ONLY.customerId,
      `${b.marker} only-customer`,
      `only-b-${B_ONLY.customerId}@example.com`,
    ]);
    await db.query("INSERT INTO products (org_id, product_id, sku, name, category_id, list_price) VALUES ($1, $2, 'ONLY-IN-B', $3, 1, 999)", [
      b.orgId,
      B_ONLY.productId,
      `${b.marker} only-product`,
    ]);
    await db.query("INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) VALUES ($1, $2, $3, $4, '2025-12-31')", [
      b.orgId,
      B_ONLY.orderId,
      B_ONLY.orderRef,
      B_ONLY.customerId,
    ]);
    await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 999)", [
      b.orgId,
      B_ONLY.orderId,
      B_ONLY.productId,
    ]);
    await db.query("COMMIT");
  });
  return { a, b };
}

/** The strings that must never appear in anything company A is shown. */
export function bSecrets(b: Company): string[] {
  return [b.marker, B_ONLY.orderRef, "ONLY-IN-B", `only-b-${B_ONLY.customerId}`, "424242", "424,242"];
}
