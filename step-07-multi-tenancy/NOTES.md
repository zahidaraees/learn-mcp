Live MCP URL: https://workers.dev
my Live MCP : https://learn-mcp-step-07.zahidaraeesi.workers.dev/mcp


# Step 07 notes

The step 06 production server, extended to support **hybrid multi-tenancy** (`shared` pool vs. `dedicated` enterprise databases). Shared-tier companies continue to share one Neon database protected by forced Row-Level Security (`HYPERDRIVE`), while enterprise/dedicated companies are dynamically routed to their own isolated Neon database (`HYPERDRIVE_ENTERPRISE`) via a `public.tenants` lookup table, with query caching disabled on all Hyperdrive bindings.

## What changed from step 06

| Area | Step 06 | Step 07 |
|---|---|---|
| Tenant isolation model | Single shared Neon database (`HYPERDRIVE`) with forced RLS | Hybrid: `shared` companies on `HYPERDRIVE` (forced RLS) + `dedicated` companies routed to `HYPERDRIVE_ENTERPRISE` |
| Tenant routing table | None (`org_id` from session only) | `public.tenants` in the shared database (`org_id`, `tier`, `database_binding`) |
| Hyperdrive bindings | 1 (`HYPERDRIVE`) | 2 (`HYPERDRIVE` for shared pool, `HYPERDRIVE_ENTERPRISE` for dedicated enterprise branch; caching disabled on both) |
| Tenant router (`src/tenant/router.ts`) | Direct `forTenant` call | Resolves company tier from `public.tenants`, fails closed if binding is invalid/missing, and connects via the matching Hyperdrive binding |
| Multi-database scripts | Single-branch migration & seeding | `migrate-all.ts`, `set-tenant-tier.ts`, and multi-database `seed-company.ts` (`--database ENTERPRISE`) |

## Setup, in order

1. **Neon branches:** Branched `step-07` (`ep-twilight-fire-aiq4rs13`) for shared production, `step-07-test` (`ep-long-lab-aiwltdqh`) for tests, and created a dedicated enterprise branch (`ep-odd-river-ailzm9ts`).
2. **Migrations & least-privilege role:** Applied migrations across shared and enterprise branches (`npm run db:migrate:all`) and configured `step06_app` (`NOBYPASSRLS`) passwords on each branch.
3. **Hyperdrive configs (caching disabled):**
   - `HYPERDRIVE` (`4087a92c6f0945fea802f7191c5da058`) -> `step-07` (`ep-twilight-fire-aiq4rs13`) as `step06_app`.
   - `HYPERDRIVE_ENTERPRISE` (`1429c41ad7b84a9a9dada6e027b2e0d7`) -> `ep-odd-river-ailzm9ts` as `step06_app`.
4. **D1 & KV:** Created `learn-mcp-step-07-auth` (`d9418263-3e30-43f5-a034-b9500be22344`) and `learn-mcp-step-07-kv` (`dcc36c29d9d849f6b324b777ebc74b4e`), applied remote D1 migrations, and signed up `zrsoft's company` (`36e0XhYE2dQqHwSwpxFJ02Y0mb8bFPWf`) via `/account`.
5. **Seeding & Tier Promotion:**
   - Seeded `299` orders and `734` order lines into `ENTERPRISE` (`npm run db:seed -- --org 36e0XhYE2dQqHwSwpxFJ02Y0mb8bFPWf --database ENTERPRISE`).
   - Promoted `zrsoft's company` to `dedicated` (`npm run db:tenant:set-tier -- --org 36e0XhYE2dQqHwSwpxFJ02Y0mb8bFPWf --tier dedicated --database ENTERPRISE`).
6. **Verification:** Passed all 18 test files (202 tests including data-matrix isolation tests), deployed via `npm run deploy`, and verified live OAuth connections and dedicated data in Claude (`claude.png`) and ChatGPT (`chatgpt.png`).

## Where each connection string goes

| Name | Branch | Role | Where it lives |
|---|---|---|---|
| `HYPERDRIVE` origin | `step-07` (`ep-twilight-fire-aiq4rs13`) | `step06_app` | Cloudflare Hyperdrive config |
| `HYPERDRIVE_ENTERPRISE` origin | Enterprise (`ep-odd-river-ailzm9ts`) | `step06_app` | Cloudflare Hyperdrive config |
| `MIGRATION_DATABASE_URL` | `step-07` (`ep-twilight-fire-aiq4rs13`) | `neondb_owner` | `.env.migrate` |
| `MIGRATION_DATABASE_URL_ENTERPRISE` | Enterprise (`ep-odd-river-ailzm9ts`) | `neondb_owner` | `.env.migrate` |
| `TEST_DATABASE_URL` | `step-07-test` (`ep-long-lab-aiwltdqh`) | `neondb_owner` | `.dev.vars` |

## Reflection

- **What I learned:** I learned how to architect hybrid multi-tenancy on Cloudflare Workers and Neon by combining Row-Level Security (RLS) for shared-pool tenants with dynamic Hyperdrive binding routing (`HYPERDRIVE_ENTERPRISE`) for dedicated enterprise tenants, backed by a fail-closed `public.tenants` lookup table.
- **What was hard and how I got past it:** Keeping track of separate Neon branches (`step-07` production, `step-07-test`, and the dedicated enterprise branch), fixing subtle formatting issues in `.env.migrate`, and understanding that tier routing lives in Postgres `public.tenants` rather than D1 `organization.metadata` took careful debugging, which I resolved by inspecting the router and migration scripts and verifying each branch endpoint.
- **What I will learn next on your own:** I want to learn how to automate tenant tier migrations—moving an existing company's live rows from the shared database to a newly provisioned dedicated database with zero downtime.
