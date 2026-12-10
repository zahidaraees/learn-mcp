Live MCP URL: https://learn-mcp-step-06.zahidaraeesi.workers.dev/mcp

> Check this line after `npm run deploy`: Wrangler prints the real URL. It must match `BETTER_AUTH_URL` in `wrangler.jsonc` exactly (plus `/mcp`).

# Step 06 notes

The step 05 server, made ready for paying customers. The Worker now reaches Neon only through **Hyperdrive**, connects as a **least-privilege connector role** (`step06_app`, no `BYPASSRLS`), sets the company **per transaction** through one helper, and Postgres itself filters every business table with **forced row-level security**. Six tools are new: five paged or summarised reads and one transactional write.

## What changed from step 05

| Area | Step 05 | Step 06 |
|---|---|---|
| How the Worker reaches Neon | `DATABASE_URL` secret, a new connection per call | `HYPERDRIVE` binding (pooled, query caching off); no connection string in the Worker |
| Role the Worker uses | `step05_reader` (made in the console: in `neon_superuser`, so it has `BYPASSRLS`) | `step06_app`, made in SQL (0007) with `NOBYPASSRLS`, read + insert only (0008) |
| Company filter | `WHERE org_id = $1` in each query | the same, **plus** forced RLS on every `org_id` table (0009), with the company set by `set_config('app.tenant_id', $1, true)` in `forTenant` |
| Tools | 3 read tools + `list_company_members` | + `list_orders`, `get_order`, `list_customers`, `list_products`, `get_sales_summary`, `create_order` |
| Scopes | `sales:read`, `members:read` | + `sales:write` (members and admins hold the `sales: create` permission) |

## Files

- `db/migrations/0006_order_audit_columns.sql`: `orders.created_by`, `created_at` and `idempotency_key` (unique per company).
- `db/migrations/0007_app_role.sql`: creates `step06_app` with `NOBYPASSRLS`, no password (committed files hold no secrets), a 5 s statement timeout.
- `db/migrations/0008_least_privilege_grants.sql`: `SELECT` on the five tables and `staging.flat_sales`, `INSERT` on `orders` and `order_items`, the order ID sequence; `TRUNCATE` revoked from everyone including the owner; no `EXECUTE` on functions for `PUBLIC`; `step05_reader`'s rights revoked on this branch.
- `db/migrations/0009_row_level_security.sql`: `ENABLE` + `FORCE` + one `tenant_isolation` policy (`FOR ALL TO PUBLIC`, `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)`) on every table with an `org_id` column, found from the catalog.
- `src/db/tenant.ts`: `forTenant(ctx, work, { mode })`, the only module that imports `pg` (replaces `src/db/client.ts`).
- `src/sales/orders.ts` (`list_orders`, `get_order`, `create_order`), `catalog.ts` (`list_customers`, `list_products`), `summary.ts` (`get_sales_summary`), `cursor.ts` (keyset cursors bound to their filters), `errors.ts` (recoverable errors and the one "not found"), `order-schemas.ts` (Zod schemas), `tools.ts` (registration, access checks, error handling).
- `src/auth/permissions.ts`: `sales:write` scope, `sales: ["read", "create"]` for members and admins, `TOOL_ACCESS` entries for the six new tools.
- `db/seed.ts`: reads the demo rows as company `demo`, then writes them as the target company, in one transaction.
- `scripts/set-app-role-password.ts` (`npm run db:app-role-password`): sets a random password for `step06_app` on one branch and prints its connection string once.
- Tests: `tenant.test.ts`, `rls-config.test.ts`, `data-matrix.test.ts`, `query-check.test.ts`, `orders-tools.test.ts`, plus `two-companies.ts` and `app-role.ts` helpers; the step 05 tests were updated, not removed.
- `.dev.vars.example`, `.env.example`, `migrate.env.example`: placeholders only.

## Setup, in order (run by hand)

1. **Neon branches.** In the Neon console: `step-06` from `step-05`; `step-06-test` from `step-05-test` (it carries step 5's test marker, which the tests accept and rename).
2. **Migrate production.** Put `step-06`'s **owner, direct** string in `.env.migrate`, then `npm run db:migrate`. Then create `step-06-dev` **from `step-06`** (so it already has the migrations and the role). Delete the `step05_reader` role for `step-06` and `step-06-dev` in the console.
3. **Role passwords.** `npm run db:app-role-password` against `step-06` (for Hyperdrive), then again with `MIGRATION_DATABASE_URL` set to `step-06-dev`'s owner string (for `.env`).
4. **Hyperdrive.** `npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string="<step06_app string for step-06>"`, paste the id into `wrangler.jsonc`, and confirm with `npx wrangler hyperdrive get <id>` that caching is disabled.
5. **D1.** `npx wrangler d1 create learn-mcp-step-06-auth`, paste the id, `npm run db:auth:local` and `npm run db:auth:remote`.
6. **Local files.** `.dev.vars` from `.dev.vars.example` (a new `BETTER_AUTH_SECRET`, and `step-06-test`'s owner string as `TEST_DATABASE_URL`); `.env` from `.env.example` with `step06_app`'s `step-06-dev` string.
7. `npm run typecheck`, `npm test`, `npm run dev`, then the MCP Inspector on `http://localhost:8787/mcp`.
8. `npx wrangler secret put BETTER_AUTH_SECRET`, `npm run deploy`, sign in, then `npm run db:seed -- --org <your org id>` against `step-06`.

## Where each connection string goes

| Name | Branch | Role | Host | Where it lives |
|---|---|---|---|---|
| Hyperdrive origin | `step-06` | `step06_app` | direct | Hyperdrive config only (Cloudflare) |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` | `step-06-dev` | `step06_app` | direct | `.env` (or the terminal) |
| `MIGRATION_DATABASE_URL` | the branch you migrate | `neondb_owner` | direct | `.env.migrate`, or the terminal for one run |
| `TEST_DATABASE_URL` | `step-06-test` | `neondb_owner` | direct | `.dev.vars` |

The Worker holds no connection string. The tests connect the Worker under test as `step06_app` on `step-06-test` (its password is derived from `TEST_DATABASE_URL` in `test/app-role.ts`), so they meet the same role and policies as production.

## What pooling changes, and why caching is off

Without Hyperdrive, every tool call opened a new TCP and TLS connection from wherever the Worker ran to Neon, and under load Neon would refuse new connections. Hyperdrive keeps a pool of warm connections next to the database; each call borrows one for one transaction and gives it back when `forTenant` closes its client. Because the next request may get the **same** connection, the company is set with `set_config('app.tenant_id', $1, true)`: the `true` ends it with the transaction. (After it ends, `current_setting('app.tenant_id', true)` returns an empty string, which matches no `org_id`, so the next request still sees nothing until it sets its own company; `test/tenant.test.ts` checks this.)

Query caching is off because Hyperdrive's cache keys on the query text. `SELECT ... FROM customers WHERE org_id = $1` is the same text for every company, and the company set by `set_config` is invisible to the cache, so a cached answer for one company could be handed to another.

## Which check catches which bug

| Planted bug | Data matrix (`data-matrix.test.ts`) | Config check (`rls-config.test.ts`) | Query check (`query-check.test.ts`) |
|---|---|---|---|
| 1. `orders` policy with `WITH CHECK (true)` | **Caught**: "can't insert a row for B" and "with no company set ... writes nothing" fail (the insert succeeds) | **Caught**: the policy's `WITH CHECK` isn't the tenant expression | not run |
| 2. `list_customers` queries outside `forTenant` | **Caught**: "does show A its own rows" fails (no company set, so RLS returns nothing) | passes (nothing in the database changed) | passes |
| 3. `list_customers` with no `org_id` in its `WHERE` | **Passes**: RLS still hides B's rows, so nothing leaks today | passes | **Caught**: the answer as the owner (`BYPASSRLS`) differs from the answer as `step06_app` |

Why the matrix can't see bug 3: row-level security is the second guard, and it is still working. The query check takes it away on purpose. It runs every tool query twice through the same `forTenant`: once as `step06_app` and once as the test branch's owner, which on Neon has `BYPASSRLS` through `neon_superuser`. A query that filters on `org_id` itself gives the same answer both ways.

Why bug 2 needs the positive check: a query that never set the company fails closed and returns no rows, which looks like perfect isolation unless the test also checks that A sees its own rows.

Each bug was planted, the tests were run, and the bug was removed. The output (abridged):

```text
BUG 1 (0010_planted_with_check_true.sql: orders policy WITH CHECK (true))
  × can't insert a row for B into any table (WITH CHECK)
      public.orders: {"ok":true,"rowCount":1,"rows":[]}: expected false to be true
  × with no company set, sees nothing and writes nothing (fails closed)
  × gives each a policy whose USING and WITH CHECK both compare org_id ...
      public.orders.tenant_isolation WITH CHECK: expected 'true' to be '(org_id = current_setting(...'
  Tests  3 failed | 18 passed (21)

BUG 2 (list_customers runs on its own pg Client, outside forTenant)
  × does show A its own rows (so a query that ran with no company set can't pass as isolation)
      expected [] to deeply equal [ 'MARKER-A-…' ]
  Tests  1 failed | 9 passed (10)

BUG 3 (list_customers: WHERE $1::text IS NOT NULL instead of WHERE org_id = $1)
  data-matrix.test.ts   passed
  × list_customers: the same answer with and without row-level security
  × list_customers search: the same answer with and without row-level security
  Test Files  1 failed | 1 passed (2)
```

After removing all three: `Test Files 12 passed (12), Tests 147 passed (147)`.

## The gaps row-level security doesn't cover (book lesson 19.10)

- **The company in every key**: unchanged from step 5; every primary, unique and foreign key includes `org_id`, and so does the new idempotency key.
- **Identical "not found"**: `get_order` and `create_order` give the same message for another company's order, customer or product as for one that doesn't exist (`errors.ts`; checked in the matrix).
- **Roles that skip it**: `step06_app` has `NOBYPASSRLS`, belongs to no role, owns nothing (`rls-config.test.ts`). The owner does bypass it on Neon, so it is used only by scripts on my machine.
- **`SECURITY DEFINER` functions, views and materialized views**: none that `step06_app` can run or read (`rls-config.test.ts`); any future view must be `security_invoker`.
- **`TRUNCATE`**: revoked from everyone (0008), checked in both tests.
- **Caches**: Hyperdrive query caching off.
- **Logs and errors**: tool errors log the tool, company, user, error ID and the Postgres code and constraint name only, never row values or the database's message text; the model sees a generic message with the error ID.

## Confirming requests go through Hyperdrive

- In the Cloudflare dashboard, open Hyperdrive, then `learn-mcp-step-06`: its query and connection metrics rise while you use the tools.
- In the Neon console for `step-06`, open Monitoring: the connections come from `step06_app`, and their number stays small however many tool calls you make.
- `npx wrangler secret list` shows no `DATABASE_URL`, and `wrangler.jsonc` has no connection string, so Hyperdrive is the only way in.

## Prompts to try in Claude and ChatGPT

- "Show me our 10 most recent orders." Then "Show me the next page."
- "List the March 2025 orders for Ayesha Traders."
- "What were our sales by month this year? Which 5 products brought in the most?"
- "Record an order for Ayesha Traders: 4 reams of A4 Copy Paper and 1 stapler." (Claude should look up the IDs, confirm, then call `create_order`.)
- "Show me the order you just created."


 Live MCP Server URL: https://learn-mcp-step-06.zahidaraeesi.workers.dev/mcp

## Practice

Practice:
- Database Architecture & Least-Privilege Access: Connected Cloudflare Workers to the live Neon Postgres step-06 branch (ep-sparkling-sky-ailjr0id) through Cloudflare Hyperdrive (3dacbb4983e843dca4fc0f90b7f1cabb) using the restricted step06_app role (NOBYPASSRLS) instead of neondb_owner, keeping Better Auth users and organizations isolated in Cloudflare D1.
- Forced Row-Level Security (RLS): Enabled FORCE ROW LEVEL SECURITY across all 10 business tables so every query is dynamically scoped by the app.tenant_id session variable inside transactions, verified with a 10-table RLS test matrix (147 tests passing).
- Production Read & Write Capabilities: Implemented deterministic cursor-based (keyset) pagination for listing orders and added a transactional create_order tool protected by idempotency keys to prevent duplicate writes.
- Live Verification: Seeded 299 production orders into the live step-06 branch, promoted Hyperdrive from step-06-dev to the live branch, and verified OAuth login, tenant-scoped queries, pagination, and transactional order creation in both Claude (claude.png) and ChatGPT (chatgpt.png).

## Reflection

- What I learned: How to run a production multi-tenant Postgres database behind Cloudflare Hyperdrive using a least-privilege role (step06_app), enforce tenant isolation at the database layer with FORCE ROW LEVEL SECURITY and app.tenant_id, and build safe, idempotent transactional write tools alongside keyset pagination.
- What was hard and how I got past it: Promoting the Hyperdrive configuration from step-06-dev to the live step-06 branch initially failed with DNS lookup (code: 2008) and invalid credential (code: 2013) errors due to mismatched endpoint region routing (c-4.us-east-1) and role credentials. I resolved this by verifying the exact Neon pooled endpoint string and resetting the step06_app role password on the live step-06 branch before updating Hyperdrive.
- What I will learn next on my own: How to design multi-tenant isolation architectures across shared and dedicated databases in Step 07 (step-07-multi-tenancy) and enforce strict tenant context propagation across every MCP request.