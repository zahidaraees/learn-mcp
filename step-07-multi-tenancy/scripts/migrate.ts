// Applies the Neon migrations in db/migrations/ to one database branch.
//
//   npm run db:migrate          apply every migration that hasn't run yet
//   npm run db:migrate:status   list what has run and what is pending
//
// It connects with MIGRATION_DATABASE_URL: the branch OWNER's DIRECT connection
// string (no "-pooler" in the host), because migrations create tables and the
// runner holds a lock for the whole run. Put it in .env.migrate (git-ignored),
// or set it in your terminal to point at another branch for one run. The
// deployed Worker never sees this string; it connects as step06_app through Hyperdrive.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { appliedMigrations, migrate, pendingMigrations, toMigrationFiles } from "./migrate-core.ts";

const root = join(import.meta.dirname, "..");
const envFile = join(root, ".env.migrate");
// A value already set in the terminal wins over the file.
if (existsSync(envFile)) process.loadEnvFile(envFile);

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error(
    "MIGRATION_DATABASE_URL is not set. Copy migrate.env.example to .env.migrate and paste the branch owner's " +
      "direct connection string from the Neon console (Connect, with connection pooling turned off).",
  );
  process.exit(1);
}

const dir = join(root, "db", "migrations");
const files = toMigrationFiles(
  readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") })),
);

const client = new pg.Client({ connectionString: url });
// Without a listener, a dropped connection would crash the script with an unhandled error.
client.on("error", (error) => console.error("Database connection error:", error.message));

const host = new URL(url).hostname;
try {
  await client.connect();
  // RAISE NOTICE messages from migrations (0005, 0008 and 0009 use them) are shown, not lost.
  // (42P07 is "already exists, skipping" from CREATE ... IF NOT EXISTS: expected, so not shown.)
  client.on("notice", (notice) => {
    if (notice.code !== "42P07") console.log(`  notice: ${notice.message}`);
  });
  console.log(`Database: ${host}`);

  if (process.argv.includes("--status")) {
    const applied = await appliedMigrations(client);
    const pending = pendingMigrations(files, applied);
    for (const a of applied) console.log(`  applied  ${a.name}`);
    for (const p of pending) console.log(`  pending  ${p.name}`);
    console.log(`${applied.length} applied, ${pending.length} pending.`);
  } else {
    const ran = await migrate(client, files, (message) => console.log(message));
    console.log(ran.length ? `Applied ${ran.length} migration(s).` : "Done.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
