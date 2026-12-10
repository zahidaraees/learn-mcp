// The database module: tool queries run in a READ ONLY transaction, so even a
// mistaken write is refused by Postgres itself.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DatabaseNotConfiguredError, withReadOnly } from "../src/db/client";

describe("withReadOnly", () => {
  it("refuses a write, even on a connection whose role could write", async () => {
    // In tests DATABASE_URL is the test branch's owner, so the refusal comes
    // from the transaction, not from the role.
    await expect(
      withReadOnly(env.DATABASE_URL, (db) => db.query("UPDATE customers SET city = 'Nowhere' WHERE org_id = 'demo'")),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("returns dates as text and money and counts as numbers", async () => {
    const row = await withReadOnly(env.DATABASE_URL, async (db) => {
      const { rows } = await db.query<{ d: unknown; n: unknown; c: unknown }>(
        "SELECT order_date AS d, (SELECT list_price FROM products WHERE org_id = 'demo' LIMIT 1) AS n, count(*) OVER () AS c FROM orders WHERE org_id = 'demo' LIMIT 1",
      );
      return rows[0]!;
    });
    expect(row.d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof row.n).toBe("number");
    expect(typeof row.c).toBe("number");
  });

  it("explains a missing DATABASE_URL instead of failing obscurely", async () => {
    await expect(withReadOnly(undefined, async () => 1)).rejects.toBeInstanceOf(DatabaseNotConfiguredError);
  });
});
