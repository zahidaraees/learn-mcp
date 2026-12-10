import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`, with a simulated KV
// namespace and D1 database. The D1 migrations are read here and applied by
// test/setup.ts, so the tests use exactly the schema the Worker uses.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The real secret lives in .dev.vars and Wrangler secrets.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
