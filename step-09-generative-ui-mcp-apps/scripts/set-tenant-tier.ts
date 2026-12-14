// Puts one company on a tier, in the SHARED database's tenants table.
//
//   npm run db:tenant:set-tier -- --org <organization-id> --tier dedicated --database ENTERPRISE
//   npm run db:tenant:set-tier -- --org <organization-id> --tier shared
//
// --database ENTERPRISE means the binding HYPERDRIVE_ENTERPRISE and the variable
// MIGRATION_DATABASE_URL_ENTERPRISE (see scripts/tenant-databases.ts). The script
// refuses a dedicated database that isn't configured or isn't fully migrated, so
// the Worker is never sent to a database it can't use.
//
// It changes WHERE the Worker looks, not where the data is: move or seed the
// company's rows in the target database yourself first (npm run db:seed -- --org
// <id> --database ENTERPRISE seeds the demo data there). It writes as the owner,
// and sets the company for the transaction like every other script, so row-level
// security applies to it too.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { appliedMigrations, pendingMigrations, toMigrationFiles } from "./migrate-core.ts";
import { loadMigrateEnv, tenantDatabase } from "./tenant-databases.ts";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const orgId = flag("org");
const tier = flag("tier");
const databaseName = flag("database");

if (!orgId || !/^[A-Za-z0-9_-]{1,128}$/.test(orgId) || (tier !== "shared" && tier !== "dedicated")) {
  console.error("Usage: npm run db:tenant:set-tier -- --org <organization-id> --tier shared|dedicated [--database <NAME>]");
  process.exit(1);
}
if (tier === "dedicated" && !databaseName) {
  console.error("A dedicated tier needs --database <NAME> (for example ENTERPRISE, for HYPERDRIVE_ENTERPRISE).");
  process.exit(1);
}

loadMigrateEnv();

try {
  const shared = tenantDatabase("shared");
  let binding: string | null = null;

  if (tier === "dedicated") {
    const target = tenantDatabase(databaseName!);
    binding = target.binding;
    // Refuse a database that isn't fully migrated: tools would fail on it.
    const dir = join(import.meta.dirname, "..", "db", "migrations");
    const files = toMigrationFiles(
      readdirSync(dir)
        .filter((n) => n.endsWith(".sql"))
        .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
    );
    const client = new pg.Client({ connectionString: target.url });
    client.on("error", (error) => console.error("Database connection error:", error.message));
    await client.connect();
    try {
      const pending = pendingMigrations(files, await appliedMigrations(client));
      if (pending.length) throw new Error(`${target.name} has ${pending.length} pending migration(s). Run npm run db:migrate:all first.`);
    } finally {
      await client.end();
    }
  }

  const client = new pg.Client({ connectionString: shared.url });
  client.on("error", (error) => console.error("Database connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
      [orgId, tier, binding],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
  console.log(`Company ${orgId} is now on the ${tier} tier${binding ? ` (${binding})` : ""}. Its next request uses it.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
