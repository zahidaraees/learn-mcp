// Gives the Worker's connector role, step06_app, a new random password on ONE
// Neon branch, and prints that role's connection string once.
//
//   npm run db:app-role-password
//
// Run it after npm run db:migrate on a branch (migration 0007 creates the role
// without a password, because migrations are committed). It connects as the
// owner, with MIGRATION_DATABASE_URL from .env.migrate or your terminal, exactly
// like the migrations, so it changes the branch that string points at.
//
// Where the printed string goes:
// - step-08 (production): only into the learn-mcp-step-08 Hyperdrive config, created
//   with query caching disabled (cf hyperdrive create takes the origin as separate
//   --origin-* parts and has no caching flag, so pass a --body with "caching": {"disabled": true},
//   or create it in the dashboard and turn caching off). Update that config after a reset;
// - step-08-dev: into .env as CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.
// The password is saved nowhere by this script. Running it again replaces the
// password, so update Hyperdrive (or .env) afterwards.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const ROLE = "step06_app";

const envFile = join(import.meta.dirname, "..", ".env.migrate");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!ownerUrl) {
  console.error("MIGRATION_DATABASE_URL is not set. See migrate.env.example.");
  process.exit(1);
}

// 32 random bytes: far above Neon's minimum strength for passwords set in SQL.
// base64url has no characters that need escaping in SQL or in a URL.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error("Database connection error:", error.message));
try {
  await client.connect();
  const role = await client.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE]);
  if (role.rows.length === 0) {
    console.error(`Role ${ROLE} doesn't exist on this branch yet. Run npm run db:migrate first.`);
    process.exitCode = 1;
  } else if (role.rows[0]!.rolbypassrls) {
    // Never hand out a connection string that would skip row-level security.
    console.error(`Role ${ROLE} has BYPASSRLS, which skips every policy. Fix it (ALTER ROLE ${ROLE} NOBYPASSRLS) before using it.`);
    process.exitCode = 1;
  } else {
    // ALTER ROLE can't take a parameter, so the value is quoted by the driver.
    await client.query(`ALTER ROLE ${ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);

    const url = new URL(ownerUrl);
    url.username = ROLE;
    url.password = password;
    if (!url.searchParams.has("sslmode")) url.searchParams.set("sslmode", "require");
    if (url.hostname.includes("-pooler")) {
      console.warn("Note: this host is Neon's pooler. Hyperdrive pools for you: use the DIRECT host (without -pooler).");
    }
    console.log(`New password set for ${ROLE} on ${url.hostname}.`);
    console.log("Its connection string (shown once, saved nowhere; don't paste it into a committed file):\n");
    console.log(url.toString());
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
