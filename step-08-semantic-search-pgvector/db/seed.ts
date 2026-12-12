// Copies the demo company's sales data into a real company, so a signed-in
// account has something to ask about. Used by scripts/seed-company.ts and by
// the tests.
//
// Every row keeps its IDs: they are unique per company, because org_id is part
// of every key, so the copy can never collide with or point at the demo rows.
import type { Queryable } from "../scripts/migrate-core.ts";

export const DEMO_ORG_ID = "demo";

export type SeedResult = { ok: true; orders: number; lines: number } | { ok: false; reason: string };

// Row-level security (migration 0009) shows a transaction only the rows of the
// company set with set_config('app.tenant_id', ..., true). So the copy runs in
// one transaction in two halves: it reads the demo company's rows while the
// company is "demo", then switches the company and writes them as the target.
// The owner role on Neon has BYPASSRLS and would see everything anyway, but the
// script doesn't rely on that: it works the same as a role that doesn't.

/** The tables copied, parents before children, so every foreign key finds its row. */
const COPIES = [
  { table: "categories", columns: ["category_id", "name"] },
  { table: "customers", columns: ["customer_id", "name", "email", "city"] },
  // Step 08: the description and its embedding come too (same text, same model, so the same vector).
  { table: "products", columns: ["product_id", "sku", "name", "category_id", "list_price", "description", "description_embedding"] },
  { table: "orders", columns: ["order_id", "order_ref", "customer_id", "order_date"] },
  { table: "order_items", columns: ["order_id", "product_id", "quantity", "unit_price"] },
  // The old spreadsheet too, so compare_designs has the "before" to show.
  // row_id is left out: the identity column gives the copies new numbers.
  {
    table: "staging.flat_sales",
    columns: ["order_ref", "order_date", "customer_name", "customer_email", "customer_city", "product_names", "category", "unit_price", "quantity"],
    orderBy: "row_id",
  },
] as const;

const setTenant = (db: Queryable, orgId: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

/**
 * Copies every demo row into `orgId` in one transaction. Refuses if the company
 * already has sales data, so running it twice changes nothing.
 * Run it with the owner's connection: it writes.
 */
export async function seedCompany(db: Queryable, orgId: string): Promise<SeedResult> {
  if (!orgId || orgId === DEMO_ORG_ID) return { ok: false, reason: "Give a real company's organization ID, not the demo company." };

  await db.query("BEGIN");
  try {
    await setTenant(db, orgId);
    const existing = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [orgId]);
    if ((existing.rows[0]?.n ?? 0) > 0) {
      await db.query("ROLLBACK");
      return { ok: false, reason: `Company ${orgId} already has sales data, so nothing was copied.` };
    }

    // 1. Read the demo company's rows, as the demo company.
    await setTenant(db, DEMO_ORG_ID);
    const data: string[] = [];
    for (const copy of COPIES) {
      const order = "orderBy" in copy ? ` ORDER BY ${copy.orderBy}` : "";
      const { rows } = await db.query<{ rows: string | null }>(
        `SELECT coalesce(json_agg(t${order}), '[]')::text AS rows FROM (SELECT * FROM ${copy.table} WHERE org_id = $1) AS t`,
        [DEMO_ORG_ID],
      );
      data.push(rows[0]?.rows ?? "[]");
    }

    // 2. Write them as the target company. The policies' WITH CHECK refuses any
    //    row whose org_id isn't the company set here.
    await setTenant(db, orgId);
    const counts: number[] = [];
    for (const [i, copy] of COPIES.entries()) {
      const cols = copy.columns.join(", ");
      const result = await db.query(
        `INSERT INTO ${copy.table} (org_id, ${cols}) SELECT $1, ${cols} FROM json_populate_recordset(NULL::${copy.table}, $2::json)`,
        [orgId, data[i]],
      );
      counts.push(result.rowCount ?? 0);
    }
    await db.query("COMMIT");
    return { ok: true, orders: counts[3] ?? 0, lines: counts[4] ?? 0 };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
