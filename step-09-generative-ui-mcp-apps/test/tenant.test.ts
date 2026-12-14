// forTenant (src/db/tenant.ts): one transaction, one company, set for that
// transaction only, through the HYPERDRIVE binding as step06_app.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DatabaseNotConfiguredError, forTenant } from "../src/db/tenant";
import { withAppDb } from "./db";

const demo = { hyperdrive: env.HYPERDRIVE, orgId: "demo" };

describe("forTenant", () => {
  it("refuses a write in read mode, from the transaction itself", async () => {
    await expect(
      forTenant(demo, (db) => db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Read Only Test')", [db.orgId])),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("sets the company for the transaction, so a query sees that company's rows", async () => {
    const seen = await forTenant(demo, async (db) => {
      const { rows } = await db.query<{ tenant: string; n: number }>(
        "SELECT current_setting('app.tenant_id', true) AS tenant, count(*)::int AS n FROM customers",
      );
      return rows[0]!;
    });
    expect(seen.tenant).toBe("demo");
    expect(seen.n).toBeGreaterThan(0);
  });

  it("returns dates as text and money and counts as numbers", async () => {
    const row = await forTenant(demo, async (db) => {
      const { rows } = await db.query<{ d: unknown; n: unknown; c: unknown }>(
        "SELECT order_date AS d, (SELECT list_price FROM products WHERE org_id = $1 LIMIT 1) AS n, count(*) OVER () AS c FROM orders WHERE org_id = $1 LIMIT 1",
        [db.orgId],
      );
      return rows[0]!;
    });
    expect(row.d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof row.n).toBe("number");
    expect(typeof row.c).toBe("number");
  });

  it("rolls everything back when the work fails", async () => {
    await expect(
      forTenant(
        demo,
        async (db) => {
          await db.query("INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'ROLLBACK-TEST', 1, '2025-06-01')", [db.orgId]);
          throw new Error("planned failure after the first insert");
        },
        { mode: "write" },
      ),
    ).rejects.toThrow("planned failure");
    const left = await forTenant(demo, (db) => db.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_ref = 'ROLLBACK-TEST'", [db.orgId]));
    expect(left.rows).toEqual([]);
  });

  it("refuses to run without a well-formed company", async () => {
    await expect(forTenant({ hyperdrive: env.HYPERDRIVE, orgId: "" }, async () => 1)).rejects.toThrow(/valid company/);
    await expect(forTenant({ hyperdrive: env.HYPERDRIVE, orgId: "x' OR '1'='1" }, async () => 1)).rejects.toThrow(/valid company/);
  });

  it("explains a missing Hyperdrive binding instead of failing obscurely", async () => {
    await expect(forTenant({ hyperdrive: undefined, orgId: "demo" }, async () => 1)).rejects.toBeInstanceOf(DatabaseNotConfiguredError);
  });
});

describe("the company lasts for one transaction only (book lesson 19.9)", () => {
  it("is gone after COMMIT, so the next transaction on the same connection sees nothing", async () => {
    await withAppDb(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', 'demo', true)");
      const during = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
      await db.query("COMMIT");
      expect(during.rows[0]!.n).toBeGreaterThan(0);

      // Same connection, as a pooled connection would be handed to the next request.
      const after = await db.query<{ tenant: string | null; n: number }>(
        "SELECT current_setting('app.tenant_id', true) AS tenant, (SELECT count(*)::int FROM orders) AS n",
      );
      expect(after.rows[0]!.tenant ?? "").toBe("");
      expect(after.rows[0]!.n).toBe(0);
    });
  });
});
