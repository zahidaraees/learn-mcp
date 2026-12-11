// Applies the Neon migrations in db/migrations/ to EVERY tenant database: the
// shared one and each dedicated (enterprise) one, in one run (practice question 6).
//
//   npm run db:migrate:all          apply every pending migration everywhere
//   npm run db:migrate:all:status   list what has run and what is pending, per database
//
// Which databases: see scripts/tenant-databases.ts (MIGRATION_DATABASE_URL and
// MIGRATION_DATABASE_URL_<NAME> in .env.migrate). After the shared database is
// migrated, its tenants table is read, and the run fails if a dedicated company's
// binding has no MIGRATION_DATABASE_URL_<NAME>: a database the script doesn't
// know about would silently fall behind.
//
// Each database is migrated with the same runner as npm run db:migrate (one
// transaction per file, checksums, an advisory lock), so a failure in one
// database stops that database only; the others are still reported.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { appliedMigrations, migrate, pendingMigrations, toMigrationFiles, type MigrationFile } from "./migrate-core.ts";
import { loadMigrateEnv, tenantDatabases, type TenantDatabase } from "./tenant-databases.ts";

const statusOnly = process.argv.includes("--status");

loadMigrateEnv();
let databases: TenantDatabase[];
try {
  databases = tenantDatabases();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const dir = join(import.meta.dirname, "..", "db", "migrations");
const files = toMigrationFiles(
  readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
);

async function withClient<T>(db: TenantDatabase, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: db.url });
  client.on("error", (error) => console.error(`[${db.name}] connection error:`, error.message));
  await client.connect();
  client.on("notice", (notice) => {
    if (notice.code !== "42P07") console.log(`  [${db.name}] notice: ${notice.message}`);
  });
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function runOne(db: TenantDatabase, migrations: MigrationFile[]): Promise<void> {
  await withClient(db, async (client) => {
    console.log(`\n== ${db.name} (${db.binding}) on ${db.host}`);
    if (statusOnly) {
      const applied = await appliedMigrations(client);
      const pending = pendingMigrations(migrations, applied);
      console.log(`  ${applied.length} applied, ${pending.length} pending${pending.length ? `: ${pending.map((p) => p.name).join(", ")}` : ""}.`);
    } else {
      const ran = await migrate(client, migrations, (message) => console.log(`  ${message}`));
      console.log(ran.length ? `  Applied ${ran.length} migration(s).` : "  Up to date.");
    }
  });
}

/** The dedicated bindings the shared tenants table names. Needs the owner (BYPASSRLS on Neon) to see every row. */
async function bindingsInTenantsTable(shared: TenantDatabase): Promise<string[] | null> {
  return withClient(shared, async (client) => {
    const exists = await client.query<{ ok: boolean }>("SELECT to_regclass('public.tenants') IS NOT NULL AS ok");
    if (!exists.rows[0]?.ok) return null; // 0010 not applied yet (status mode on an old branch)
    const role = await client.query<{ sees_all: boolean }>(
      "SELECT rolsuper OR rolbypassrls AS sees_all FROM pg_roles WHERE rolname = current_user",
    );
    if (!role.rows[0]?.sees_all) {
      console.warn("  Note: this role can't see past row-level security, so the tenants table can't be checked for missing databases.");
      return null;
    }
    const { rows } = await client.query<{ binding: string }>(
      "SELECT DISTINCT database_binding AS binding FROM public.tenants WHERE tier = 'dedicated' ORDER BY 1",
    );
    return rows.map((r) => r.binding);
  });
}

const failures: string[] = [];
const [shared, ...dedicated] = databases;
try {
  await runOne(shared!, files);
} catch (error) {
  failures.push(`shared: ${error instanceof Error ? error.message : String(error)}`);
}
for (const db of dedicated) {
  try {
    await runOne(db, files);
  } catch (error) {
    failures.push(`${db.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (!failures.some((f) => f.startsWith("shared:"))) {
  try {
    const named = await bindingsInTenantsTable(shared!);
    const known = new Set(databases.map((d) => d.binding));
    for (const binding of named ?? []) {
      if (!known.has(binding)) {
        failures.push(
          `the tenants table sends a company to ${binding}, but MIGRATION_DATABASE_URL_${binding.replace(/^HYPERDRIVE_/, "")} isn't set, so that database wasn't migrated`,
        );
      }
    }
  } catch (error) {
    failures.push(`tenants check: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log(`\n${databases.length} database(s): shared${dedicated.length ? ` + ${dedicated.map((d) => d.name).join(", ")}` : ""}.`);
if (failures.length) {
  console.error(`\nNot everything is up to date:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(statusOnly ? "Status listed for every tenant database." : "Every tenant database is up to date.");
}
