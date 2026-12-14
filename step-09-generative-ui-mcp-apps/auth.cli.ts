// Used only by Better Auth's CLI to generate the D1 schema:
//   npx auth generate --config auth.cli.ts --output migrations/0001_better_auth.sql
// It builds the same auth server as the Worker (same plugins, same tables), but
// on an empty in-memory SQLite database, so the CLI writes the full schema.
// It never runs in the Worker, and the secret here is a placeholder.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/auth";

export const auth = createAuth(
  {
    AUTH_DB: undefined as unknown as D1Database, // not used: the database is overridden below
    BETTER_AUTH_URL: "http://localhost:8787",
    BETTER_AUTH_SECRET: "cli-only-placeholder-secret-not-used-at-runtime",
  },
  new DatabaseSync(":memory:"),
);
