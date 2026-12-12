import { existsSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { appRoleUrl } from "./test/app-role.ts";

// Run the tests inside the Workers runtime (workerd), using the same
// cloudflare.config.ts as `cf dev` and `cf deploy` (config: true), with a simulated D1
// database. The D1 migrations are read here and applied by test/setup.ts.
//
// The sales tools need a real Postgres: TEST_DATABASE_URL, a Neon branch the
// tests own (see .dev.vars.example). test/global-setup.ts resets and migrates
// it once per run and sets a password for step06_app. Then the Worker under
// test reaches it through its HYPERDRIVE binding AS step06_app, the role the
// deployed Worker uses: no BYPASSRLS, so row-level security is tested for real.
// The owner's string is bound separately (TEST_DATABASE_URL) for test helpers
// that seed data or look past the policies on purpose.
// A value set in the terminal wins over .dev.vars.
const devVars = path.join(import.meta.dirname, ".dev.vars");
if (existsSync(devVars)) process.loadEnvFile(devVars);
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? "";
// Step 07: a second database the tests own, playing the dedicated (enterprise)
// company's own database behind the HYPERDRIVE_ENTERPRISE binding.
const testDedicatedUrl = process.env.TEST_DEDICATED_DATABASE_URL ?? "";
// The Worker under test gets its HYPERDRIVE bindings from these variables, exactly
// as `cf dev` does. Set here, they always point at the TEST databases as
// step06_app, even if your shell or .env points them at step-08-dev.
// (test/global-setup.ts stops with a clear message if either URL is missing.)
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = appRoleUrl(testDatabaseUrl);
// Without a dedicated test database, the binding points at a port nothing listens
// on, so nothing can reach a real database through it by mistake.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
  appRoleUrl(testDedicatedUrl, testDatabaseUrl) || "postgresql://no_database:unused@127.0.0.1:1/no_database";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        config: true,
        // Step 08: never reach Cloudflare from the tests (the AI binding included), so they
        // need no network for it and no login. Embeddings come from the test embedder.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The real secrets live in .dev.vars and Worker secrets.
            BETTER_AUTH_URL: "http://localhost",
            // Step 08: the deterministic embedder in src/search/embedding.ts, not Workers AI.
            EMBEDDER: "test",
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
            // The owner, for test helpers only (seeding, and the query check).
            TEST_DATABASE_URL: testDatabaseUrl,
            // The dedicated test database's owner, for seeding the dedicated company.
            TEST_DEDICATED_DATABASE_URL: testDedicatedUrl,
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
