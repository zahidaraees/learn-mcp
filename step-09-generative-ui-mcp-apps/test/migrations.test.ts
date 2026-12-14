// The schema itself: migrations ran once and in order, the runner refuses an
// edited migration, and the constraints refuse bad rows from ANY writer, not
// just from our tools (practice questions 6, 14 and 15).
import { describe, expect, it } from "vitest";
import { checksumOf, pendingMigrations, toMigrationFiles } from "../scripts/migrate-core.ts";
import { withAppDb, withOwnerDb } from "./db";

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
  it("applied all eleven, once each, in order", async () => {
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
      "0011_policy_passages_pgvector.sql",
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

// Step 08: pgvector, the policy passages and the product descriptions (migration 0011).
describe("0011: search by meaning lives in the same database, under the same rules", () => {
  /** A 1,024-number vector, as bge-m3 returns, built in SQL so the test needs no model. */
  const vector1024 = (value: number) => `array_fill(${value}::real, ARRAY[1024])::vector`;

  it("installed pgvector", async () => {
    const { rows } = await withOwnerDb((db) => db.query("SELECT extname FROM pg_extension WHERE extname = 'vector'"));
    expect(rows).toEqual([{ extname: "vector" }]);
  });

  it("gave every demo product a one-sentence description", async () => {
    const { rows } = await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT set_config('app.tenant_id', 'demo', true)");
        return await db.query<{ products: number; described: number }>(
          "SELECT count(*)::int AS products, count(description)::int AS described FROM products WHERE org_id = 'demo'",
        );
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(rows[0]).toEqual({ products: 25, described: 25 });
  });

  it("refuses an embedding that isn't 1,024 numbers, so a different model can't slip in (practice question 8)", async () => {
    const code = await errorCodeOf(
      `WITH doc AS (
         INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ('demo', 'dims-check', 'Dims check', 'test') RETURNING org_id, document_id
       )
       INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
       SELECT org_id, document_id, 1, 'A rule.', '[0.1, 0.2, 0.3]'::vector FROM doc`,
    );
    expect(code).toBe("22000"); // data_exception: expected 1024 dimensions, not 3
  });

  it("refuses a passage that points at another company's document (the company is in the foreign key)", async () => {
    const code = await errorCodeOf(
      `WITH doc AS (
         INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ('demo', 'fk-check', 'FK check', 'test') RETURNING document_id
       )
       INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
       SELECT 'other-company', document_id, 1, 'A rule.', ${vector1024(0.1)} FROM doc`,
    );
    expect(code).toBe("23503"); // foreign_key_violation
  });

  it("lets the connector store a passage and find it by cosine distance, for its own company only", async () => {
    const found = await withAppDb(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT set_config('app.tenant_id', 'demo', true)");
        await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ('demo', 'search-check', 'Search check', 'test')");
        await db.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES
             ('demo', 'search-check', 1, 'Close rule.', ${vector1024(0.5)}),
             ('demo', 'search-check', 2, 'Far rule.', (SELECT array_agg(CASE WHEN i % 2 = 0 THEN 1 ELSE -1 END)::real[] FROM generate_series(1, 1024) AS i)::vector)`,
        );
        const nearest = await db.query<{ line: number; distance: number }>(
          `SELECT line, embedding <=> ${vector1024(0.25)} AS distance FROM policy_passages
           WHERE document_id = 'search-check' ORDER BY embedding <=> ${vector1024(0.25)} LIMIT 1`,
        );
        // With no company set, the same search sees nothing (row-level security fails closed).
        await db.query("SELECT set_config('app.tenant_id', '', true)");
        const unscoped = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages");
        return { nearest: nearest.rows[0], unscoped: unscoped.rows[0]?.n };
      } finally {
        await db.query("ROLLBACK");
      }
    });
    // Same direction as the question, so cosine distance 0: the closest rule.
    expect(found.nearest?.line).toBe(1);
    expect(found.nearest?.distance).toBeCloseTo(0, 5);
    expect(found.unscoped).toBe(0);
  });
});
