// Bindings that exist only in tests (set in vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The test branch's OWNER connection string, for test helpers only. The Worker uses HYPERDRIVE. */
    TEST_DATABASE_URL: string;
    /** Step 07: the dedicated test database's OWNER string. The Worker uses HYPERDRIVE_ENTERPRISE. */
    TEST_DEDICATED_DATABASE_URL: string;
  }
}
