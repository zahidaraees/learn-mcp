// Runs once, in Node, before any test: gives the tests a freshly migrated
// Postgres of their own (TEST_DATABASE_URL), so they test real SQL, not a mock.
//
// Every run starts from empty and applies all migrations, which also proves the
// checklist item "the migrations run cleanly on a fresh branch". Then it runs
// the migrations again and fails if anything is applied twice.
//
// Then it gives step06_app (created by migration 0007) the test password from
// test/app-role.ts, so the Worker under test can connect as the connector role.
//
// Safety: it only resets a database that is empty or that it marked as its own
// on an earlier run. Point TEST_DATABASE_URL at step-06 or step-06-dev by
// mistake and it stops instead of wiping your data. A branch made from
// step-05-test carries step 5's marker, which counts as ours and is renamed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { migrate, toMigrationFiles } from "../scripts/migrate-core.ts";
import { APP_ROLE, appRolePassword } from "./app-role.ts";

const MARKER = "public.__step06_test_database";
const STEP05_MARKER = "public.__step05_test_database";
// Everything the migrations create in public. staging is dropped as a whole schema.
const PUBLIC_TABLES = ["order_items", "orders", "products", "customers", "categories", "schema_migrations"];

export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Create a Neon branch named step-06-test and add its owner's direct " +
        "connection string to .dev.vars (see .dev.vars.example). The tests reset that database on every run.",
    );
  }

  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Test database connection error:", error.message));
  await client.connect();
  try {
    const { rows } = await client.query<{ tables: number; marked: boolean }>(
      `SELECT (SELECT count(*)::int FROM pg_tables WHERE schemaname IN ('public', 'staging')) AS tables,
              to_regclass($1) IS NOT NULL OR to_regclass($2) IS NOT NULL AS marked`,
      [MARKER, STEP05_MARKER],
    );
    const { tables, marked } = rows[0]!;
    if (tables > 0 && !marked) {
      throw new Error(
        "TEST_DATABASE_URL points at a database that has tables but wasn't created by these tests. " +
          "Refusing to reset it. Use a branch of its own, such as step-06-test.",
      );
    }

    // Start from empty.
    await client.query("SET client_min_messages = warning");
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
    for (const table of PUBLIC_TABLES) await client.query(`DROP TABLE IF EXISTS public.${table} CASCADE`);
    await client.query(`DROP TABLE IF EXISTS ${STEP05_MARKER}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${MARKER} (created_at timestamptz NOT NULL DEFAULT now())`);

    const dir = join(import.meta.dirname, "..", "db", "migrations");
    const files = toMigrationFiles(
      readdirSync(dir)
        .filter((name) => name.endsWith(".sql"))
        .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
    );

    const firstRun = await migrate(client, files);
    if (firstRun.length !== files.length) {
      throw new Error(`A fresh database should apply all ${files.length} migrations, but applied ${firstRun.length}.`);
    }
    const secondRun = await migrate(client, files);
    if (secondRun.length !== 0) throw new Error(`Migrations ran twice: ${secondRun.join(", ")}.`);

    // The connector role exists now (0007); give it this test branch's password.
    await client.query(`ALTER ROLE ${APP_ROLE} WITH PASSWORD ${client.escapeLiteral(appRolePassword(url))}`);
  } finally {
    await client.end();
  }
}
