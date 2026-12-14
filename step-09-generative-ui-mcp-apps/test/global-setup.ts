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
// Step 07: it does all of this for TWO databases, the shared one
// (TEST_DATABASE_URL) and the dedicated company's own (TEST_DEDICATED_DATABASE_URL),
// with the same migrations, exactly as npm run db:migrate:all does for real.
//
// Safety: it only resets a database that is empty or that it marked as its own
// on an earlier run. Point TEST_DATABASE_URL at step-09 or step-09-dev by
// mistake and it stops instead of wiping your data. A branch made from
// step-08-test carries step 8's marker, which counts as ours and is renamed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { migrate, toMigrationFiles, type MigrationFile } from "../scripts/migrate-core.ts";
import { APP_ROLE, appRolePassword, isPostgresUrl } from "./app-role.ts";

const MARKER = "public.__step09_test_database";
// A branch made from step-08-test still carries step 08's marker: accept it and replace it.
const PREVIOUS_MARKER = "public.__step08_test_database";
// Everything the migrations create in public. staging is dropped as a whole schema.
const PUBLIC_TABLES = ["policy_passages", "policy_documents", "company_settings", "tenants", "order_items", "orders", "products", "customers", "categories", "schema_migrations"];

function requireUrl(name: "TEST_DATABASE_URL" | "TEST_DEDICATED_DATABASE_URL", branch: string): string {
  const url = process.env[name];
  if (!isPostgresUrl(url)) {
    throw new Error(
      `${name} is ${url ? "not a postgresql:// URL (is it still a placeholder?)" : "not set"}. Create a Neon branch for it ` +
        `(for example ${branch}) and add its owner's direct connection string to .dev.vars (see .dev.vars.example). ` +
        "The tests reset that database on every run. (npm run test:unit runs the tests that need no database.)",
    );
  }
  return url;
}

/** Resets one test database to empty, applies every migration twice (the second must do nothing), and sets step06_app's password. */
async function prepare(url: string, label: string, files: MigrationFile[], password: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error(`Test database (${label}) connection error:`, error.message));
  await client.connect();
  try {
    const { rows } = await client.query<{ tables: number; marked: boolean }>(
      `SELECT (SELECT count(*)::int FROM pg_tables WHERE schemaname IN ('public', 'staging')) AS tables,
              to_regclass($1) IS NOT NULL OR to_regclass($2) IS NOT NULL AS marked`,
      [MARKER, PREVIOUS_MARKER],
    );
    const { tables, marked } = rows[0]!;
    if (tables > 0 && !marked) {
      throw new Error(
        `The ${label} test database has tables but wasn't created by these tests. ` +
          "Refusing to reset it. Use a branch of its own, such as step-09-test or step-09-test-dedicated.",
      );
    }

    // Start from empty.
    await client.query("SET client_min_messages = warning");
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
    for (const table of PUBLIC_TABLES) await client.query(`DROP TABLE IF EXISTS public.${table} CASCADE`);
    await client.query(`DROP TABLE IF EXISTS ${PREVIOUS_MARKER}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${MARKER} (created_at timestamptz NOT NULL DEFAULT now())`);

    const firstRun = await migrate(client, files);
    if (firstRun.length !== files.length) {
      throw new Error(`A fresh ${label} database should apply all ${files.length} migrations, but applied ${firstRun.length}.`);
    }
    const secondRun = await migrate(client, files);
    if (secondRun.length !== 0) throw new Error(`Migrations ran twice on the ${label} database: ${secondRun.join(", ")}.`);

    // The connector role exists now (0007); give it the test password.
    await client.query(`ALTER ROLE ${APP_ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
}

/** Host and database name: two URLs that share both are the same database. */
function sameDatabase(a: string, b: string): boolean {
  const x = new URL(a);
  const y = new URL(b);
  return x.hostname === y.hostname && x.pathname === y.pathname;
}

export default async function setup(): Promise<void> {
  const sharedUrl = requireUrl("TEST_DATABASE_URL", "step-09-test");
  // The dedicated database is optional until you create it: without it, the
  // dedicated-tier tests are SKIPPED (and say so), and everything else runs.
  // The submission checklist needs them passing, so don't stop there.
  const dedicatedUrl = process.env.TEST_DEDICATED_DATABASE_URL ? requireUrl("TEST_DEDICATED_DATABASE_URL", "step-09-test-dedicated") : null;
  if (!dedicatedUrl) {
    console.warn(
      "\n⚠ TEST_DEDICATED_DATABASE_URL is not set: the dedicated-tier tests in test/tenancy/ will be SKIPPED. " +
        "Create a Neon branch for it (for example step-09-test-dedicated) and add its owner's direct string to .dev.vars.\n",
    );
  }
  if (dedicatedUrl && sameDatabase(sharedUrl, dedicatedUrl)) {
    throw new Error(
      "TEST_DEDICATED_DATABASE_URL points at the same database as TEST_DATABASE_URL. The dedicated company needs a " +
        "database of its own, or the dedicated-tier tests prove nothing.",
    );
  }

  const dir = join(import.meta.dirname, "..", "db", "migrations");
  const files = toMigrationFiles(
    readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
  );

  // One password for step06_app on both, derived from the shared URL (see test/app-role.ts).
  const password = appRolePassword(sharedUrl);
  await prepare(sharedUrl, "shared", files, password);
  if (dedicatedUrl) await prepare(dedicatedUrl, "dedicated", files, password);
}
