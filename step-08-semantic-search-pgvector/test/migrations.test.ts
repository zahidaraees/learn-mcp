// The schema itself: migrations ran once and in order, the runner refuses an
// edited migration, and the constraints refuse bad rows from ANY writer, not
// just from our tools (practice questions 6, 14 and 15).
import { describe, expect, it } from "vitest";
import { checksumOf, pendingMigrations, toMigrationFiles } from "../scripts/migrate-core.ts";
import { withOwnerDb } from "./db";

/** Runs `work` in a transaction that is always rolled back, and returns the Postgres error code it hit. */
async function errorCodeOf(sql: string, values: unknown[] = []): Promise<string | undefined> {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(sql, values);
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

describe("migrations", () => {
  it("applied all ten, once each, in order", async () => {
    const { rows } = await withOwnerDb((db) => db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY version"));
    expect(rows.map((r) => r.name)).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_read_role_grants.sql",
      "0006_order_audit_columns.sql",
      "0007_app_role.sql",
      "0008_least_privilege_grants.sql",
      "0009_row_level_security.sql",
      "0010_tenants_and_settings.sql",
    ]);
  });

  it("refuses to continue when an applied migration was edited", () => {
    const files = toMigrationFiles([{ name: "0001_first.sql", sql: "SELECT 1;" }]);
    expect(() => pendingMigrations(files, [{ version: "0001", name: "0001_first.sql", checksum: checksumOf("SELECT 2;") }])).toThrow(
      /has changed since it was applied/,
    );
  });

  it("refuses a database that has a migration this project doesn't", () => {
    expect(() => pendingMigrations([], [{ version: "0009", name: "0009_other.sql", checksum: "x" }])).toThrow(/doesn't/);
  });

  it("treats Windows line endings as the same file", () => {
    expect(checksumOf("SELECT 1;\r\nSELECT 2;\r\n")).toBe(checksumOf("SELECT 1;\nSELECT 2;\n"));
  });

  it("rejects badly named and duplicate migration files", () => {
    expect(() => toMigrationFiles([{ name: "add-tables.sql", sql: "" }])).toThrow(/not a migration file name/);
    expect(() =>
      toMigrationFiles([
        { name: "0001_a.sql", sql: "" },
        { name: "0001_b.sql", sql: "" },
      ]),
    ).toThrow(/Two migration files/);
  });
});

describe("normalization kept every order line", () => {
  it("has one 1NF line and one order_items row for every product in the spreadsheet's cells", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ flat_rows: string; flat_lines: string; lines_1nf: string; items: string }>(
        `SELECT (SELECT count(*) FROM staging.flat_sales WHERE org_id = 'demo') AS flat_rows,
                (SELECT sum(array_length(string_to_array(product_names, ';'), 1)) FROM staging.flat_sales WHERE org_id = 'demo') AS flat_lines,
                (SELECT count(*) FROM staging.sales_lines_1nf WHERE org_id = 'demo') AS lines_1nf,
                (SELECT count(*) FROM order_items WHERE org_id = 'demo') AS items`,
      ),
    );
    const counts = rows[0]!;
    expect(Number(counts.flat_lines)).toBeGreaterThan(Number(counts.flat_rows)); // some cells held lists
    expect(Number(counts.lines_1nf)).toBe(Number(counts.flat_lines));
    expect(Number(counts.items)).toBe(Number(counts.flat_lines));
  });

  it("gives the customer who moved one city: the one on their latest order", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ city: string }>("SELECT city FROM customers WHERE org_id = 'demo' AND name = 'Ayesha Traders'"),
    );
    expect(rows).toEqual([{ city: "Karachi" }]);
  });

  it("corrects the misspelled category", async () => {
    const { rows } = await withOwnerDb((db) => db.query<{ name: string }>("SELECT name FROM categories WHERE org_id = 'demo' ORDER BY name"));
    expect(rows.map((r) => r.name)).toContain("Stationery");
    expect(rows.map((r) => r.name)).not.toContain("Stationary");
  });
});

describe("constraints refuse bad rows from any writer", () => {
  it("refuses a quantity below 1 (CHECK)", async () => {
    const code = await errorCodeOf(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT 'demo', 1, p.product_id, -3, 100 FROM products AS p
       WHERE p.org_id = 'demo' AND p.product_id NOT IN (SELECT product_id FROM order_items WHERE org_id = 'demo' AND order_id = 1)
       LIMIT 1`,
    );
    expect(code).toBe("23514"); // check_violation
  });

  it("refuses an order that points at another company's customer (the company is in the foreign key)", async () => {
    // Customer 1 exists in the demo company, but not in "other-company".
    const code = await errorCodeOf(
      "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ('other-company', 'SO-X-1', 1, '2025-01-01')",
    );
    expect(code).toBe("23503"); // foreign_key_violation
  });

  it("refuses to delete a customer who has orders, so order history keeps its customer", async () => {
    const code = await errorCodeOf(
      "DELETE FROM customers WHERE org_id = 'demo' AND customer_id = (SELECT customer_id FROM orders WHERE org_id = 'demo' LIMIT 1)",
    );
    // ON DELETE RESTRICT: Postgres 17 reports foreign_key_violation (23503), and
    // Postgres 18 reports the more precise restrict_violation (23001). Either way
    // the delete is refused, which is what this test is about. (Step 08's Neon project runs 18.)
    expect(["23503", "23001"]).toContain(code);
  });

  it("refuses a second customer with the same email in one company", async () => {
    const code = await errorCodeOf(
      "INSERT INTO customers (org_id, name, email, city) SELECT org_id, 'Copy', email, city FROM customers WHERE org_id = 'demo' LIMIT 1",
    );
    expect(code).toBe("23505"); // unique_violation
  });

  it("allows the same email in a different company", async () => {
    const code = await errorCodeOf(
      "INSERT INTO customers (org_id, name, email, city) SELECT 'other-company', 'Copy', email, city FROM customers WHERE org_id = 'demo' LIMIT 1",
    );
    expect(code).toBeUndefined();
  });
});
