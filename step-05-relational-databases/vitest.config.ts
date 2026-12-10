import { existsSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`, with a simulated D1
// database. The D1 migrations are read here and applied by test/setup.ts.
//
// The sales tools need a real Postgres: TEST_DATABASE_URL, a Neon branch the
// tests own (see .dev.vars.example). test/global-setup.ts resets and migrates
// it once per run, then the Worker under test reads it as its DATABASE_URL.
// A value set in the terminal wins over .dev.vars.
const devVars = path.join(import.meta.dirname, ".dev.vars");
if (existsSync(devVars)) process.loadEnvFile(devVars);
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? "";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The real secrets live in .dev.vars and Wrangler secrets.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
            // In tests the Worker connects as the test branch's owner, so tests can
            // seed data. The read-only transaction is still tested (db.test.ts).
            DATABASE_URL: testDatabaseUrl,
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // Each test signs users up and talks to a real database over the network.
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
