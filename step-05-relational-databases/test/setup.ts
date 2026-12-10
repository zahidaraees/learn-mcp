// Applies the D1 migrations to the test database before the tests run.
// applyD1Migrations only applies migrations that haven't been applied yet, so
// running it for every test file is safe.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
