import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// npm run test:unit: the tests that need NO Neon database, in the same Workers
// runtime and with the same cloudflare.config.ts as npm test, but without its global
// setup (which resets and migrates the two test databases).
//
// Use it while your Neon test branches aren't set up yet, or for a quick check.
// It is NOT a replacement for npm test: the cross-tenant data suite, row-level
// security and the dedicated-database tests only run there.
//
// The Hyperdrive bindings point at a port nothing listens on, so a test that
// reaches for Postgres by mistake fails fast instead of finding a real database.
const NO_DATABASE = "postgresql://no_database:unused@127.0.0.1:1/no_database";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = NO_DATABASE;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = NO_DATABASE;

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
            BETTER_AUTH_URL: "http://localhost",
            // Step 08: the deterministic embedder in src/search/embedding.ts, not Workers AI.
            EMBEDDER: "test",
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
            TEST_DATABASE_URL: "",
            TEST_DEDICATED_DATABASE_URL: "",
          },
        },
      }),
    ],
    test: {
      include: [
        "test/tenancy/keys.test.ts",
        "test/tenancy/router.test.ts",
        "test/tenancy/context.test.ts",
        "test/tenancy/invitations.test.ts",
        "test/auth.test.ts",
        "test/pages.test.ts",
        "test/cimd-fetcher.test.ts",
        // Step 08: the embedders and the passage splitter need no database either.
        "test/search/embedding.test.ts",
        "test/search/passages.test.ts",
        "test/search/retrieval-eval.test.ts",
      ],
      setupFiles: ["./test/setup.ts"],
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
