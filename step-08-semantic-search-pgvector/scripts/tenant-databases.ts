// Every tenant database this project has, from .env.migrate (git-ignored) or
// the terminal. Used by migrate-all.ts, set-tenant-tier.ts and seed-company.ts.
//
//   MIGRATION_DATABASE_URL              the SHARED database's owner string (as in step 06)
//   MIGRATION_DATABASE_URL_<NAME>       a DEDICATED database's owner string; the Worker
//                                       reaches it through the HYPERDRIVE_<NAME> binding
//
// For example MIGRATION_DATABASE_URL_ENTERPRISE goes with HYPERDRIVE_ENTERPRISE in
// cloudflare.config.ts and with database_binding = 'HYPERDRIVE_ENTERPRISE' in the tenants
// table. One naming rule links the three, so the scripts can check that every
// dedicated company's database gets migrated.
//
// The strings are never printed: only their host names are.
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface TenantDatabase {
  /** "shared", or the <NAME> part of a dedicated database. */
  name: string;
  /** The Hyperdrive binding the Worker uses for it. */
  binding: string;
  url: string;
  host: string;
}

const DEDICATED = /^MIGRATION_DATABASE_URL_([A-Z0-9_]{1,64})$/;

export function loadMigrateEnv(): void {
  const envFile = join(import.meta.dirname, "..", ".env.migrate");
  // A value already set in the terminal wins over the file.
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

function hostOf(name: string, url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    throw new Error(`The connection string for "${name}" isn't a valid postgresql:// URL. Check .env.migrate (it isn't printed here).`);
  }
}

/** The shared database first, then every dedicated one, sorted by name. */
export function tenantDatabases(env: NodeJS.ProcessEnv = process.env): TenantDatabase[] {
  const shared = env.MIGRATION_DATABASE_URL;
  if (!shared) {
    throw new Error(
      "MIGRATION_DATABASE_URL is not set. Copy migrate.env.example to .env.migrate and paste the shared branch owner's " +
        "direct connection string from the Neon console (Connect, with connection pooling turned off).",
    );
  }
  const list: TenantDatabase[] = [{ name: "shared", binding: "HYPERDRIVE", url: shared, host: hostOf("shared", shared) }];
  for (const key of Object.keys(env).sort()) {
    const match = DEDICATED.exec(key);
    const url = env[key];
    if (!match || !url) continue;
    const name = match[1]!;
    list.push({ name, binding: `HYPERDRIVE_${name}`, url, host: hostOf(name, url) });
  }
  return list;
}

/** One database by name ("shared" or a dedicated <NAME>), or an error naming the variable to set. */
export function tenantDatabase(name: string, env: NodeJS.ProcessEnv = process.env): TenantDatabase {
  const found = tenantDatabases(env).find((d) => d.name === name);
  if (!found) throw new Error(`No database named "${name}". Set MIGRATION_DATABASE_URL_${name} in .env.migrate.`);
  return found;
}
