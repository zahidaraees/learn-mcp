# TENANCY.md: how the Stockroom server keeps companies apart

Step 07 decision record. Stockroom is signing many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve them all, and a single leak between them would end Stockroom's business.

## 1. The three isolation models

| | Shared schema + row-level security (pool) | Schema per tenant (bridge) | Database / Neon project per tenant (silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row has `org_id`; a forced RLS policy compares it with the company set for the transaction. A bug in a policy, a role with `BYPASSRLS` or a `TRUNCATE` can cross the line, so tests and least privilege matter. | Stronger: a query must name the schema, but all schemas share one database, its roles and its `search_path` (a wrong `search_path` is a leak). | Strongest: separate storage, compute, roles and connection string. A bug in one tenant's queries can't reach another's database. |
| **Cost** | Lowest. One database and one Hyperdrive config for everyone; a new company costs a row. | Low, but every schema adds catalog objects; hundreds of schemas slow catalog queries and backups. | Highest. A Neon project or database, a Hyperdrive config and its own compute per tenant. Fine for a few paying enterprises, not for 800 small shops. |
| **Migrations** | Once. | Once per schema: 800 tenants, 800 runs, and any that fail leave drift. | Once per database, by script (`npm run db:migrate:all`), and the script must know every database. |
| **Noisy neighbours** | One heavy tenant slows everyone on the same compute. Mitigate with per-company limits (step 11 rate limits, step 20 plans). | Same compute: same problem. | Isolated: a heavy tenant slows only itself. |
| **Backups and restore** | One backup; restoring ONE company means copying its rows out of a point-in-time branch. | Per-schema dump is possible but awkward. | Per tenant: a Neon branch or point-in-time restore of that tenant alone. |
| **Compliance and residency** | Data sits with other companies' data; some enterprise contracts forbid that. | Same database: usually the same objection. | Can live in the region and project the customer requires, with its own access logs. |
| **Offboarding** | Delete the company's rows everywhere (Neon, KV prefix, later Durable Objects). | Drop the schema. | Delete the database. |

## 2. Decision

- **Shared tier (default): shared schema with row-level security.** Every small distributor. This is the step 06 design, unchanged: `org_id` on every business row, RLS forced on every business table, the connector role `step06_app` without `BYPASSRLS`, the company set per transaction with `set_config('app.tenant_id', $1, true)` in `src/db/tenant.ts`.
- **Dedicated tier (enterprise): a Neon database of its own** for the large retailer, reached through its own Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`), with the same numbered migrations, the same connector role and the same RLS inside it as a second guard.
- **Not chosen: schema per tenant.** It costs per-schema migrations without the compliance answer the retailer actually needs.
- **Not chosen: a deployment per customer.** Every fix would ship N times.

## 3. How a request finds its company and its database

```
token (verified by requireMcpAuth)
  └─ resolveTenant (src/tenant/context.ts), once per request
       ├─ orgId, userId  ← token claims org_id and sub (chosen at connect time; never tool input)
       ├─ role           ← D1 member table, re-read on EVERY request (removal/demotion = next call)
       └─ requestId      ← new per request, for logs and the envelope of background work
  └─ createTenantData (src/tenant/router.ts), one per request
       ├─ tier           ← shared DB's tenants table, looked up on first data access, kept for the request
       ├─ shared    → HYPERDRIVE              (lookup and work share one transaction)
       └─ dedicated → HYPERDRIVE_<NAME>       (from the tenants row; unknown/missing binding = error, never a fallback)
            └─ forTenant: one transaction, company set for that transaction only, RLS filters every query
```

- The tier is resolved lazily (on the first business-data access) and then kept for the request, so `tools/list` and the D1-only tools (`list_company_members`, `invite_member`, `remove_member`) keep working if Neon is down. For a shared company, the lookup runs in the same transaction as the tool's work, so it costs no extra connection.
- `tenants` is in the shared database: one row per company not on the default tier (no row = shared). Only the owner writes it (`npm run db:tenant:set-tier`); `step06_app` may only read it, and RLS shows a transaction only its own company's row.
- A tier change applies on the next request: a new router is built per request, nothing is cached across requests.
- No tool knows the tier: the tools call `data.run(work)`; the test `the tools are the same for both tiers` checks their schemas are identical.

## 4. Every place the server touches company data, and how it gets the tenant

| Where | What | How the company is applied |
| --- | --- | --- |
| Sales tools (`src/sales/`) | Neon: customers, products, orders, staging | Tenant router → `forTenant` (company per transaction, RLS) + `org_id` in every query (checked by `test/query-check.test.ts`) |
| `get_company_settings`, `update_company_settings` | Neon `company_settings` (shared or dedicated DB) + KV cache | Router + RLS; KV key `tenantKey(ctx, "settings")` = `org:<orgId>:settings`; cache deleted after an update commits |
| `list_company_members`, `invite_member`, `remove_member` | D1 `member`, `invitation`, `user` | Company from the token in every `WHERE`; admin role re-checked from D1 on every call; writes through Better Auth's adapter, scoped by `organizationId` |
| `list_my_companies` | D1 memberships of the caller | By the verified `userId`; shows names and roles, no IDs |
| `/accept-invitation` page | D1 invitation and member | Signed-in browser session; email must match AND be verified |
| Resources, prompts | None on this server (removed in step 5) | A guessed resource URI is refused (`cross-tenant.test.ts`) |
| Logs | `console.error` JSON | `orgId`, `userId`, `requestId`, tool and error code only; never row values or database messages |
| Background work (steps 12 to 15) | Queue messages, Workflow params, tasks, events | `toEnvelope(ctx)` = `{ orgId, userId, requestId }`; handlers re-check membership and role before each consequential action |
| Durable Objects (step 11) | Per-user state | `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>` |

## 5. A company's life

- **Create:** every sign-up gets a personal company with the user as admin (step 4).
- **Invite:** `invite_member` (admin only) writes a Better Auth invitation for the caller's company and returns a link. **Limit:** this server sends no email, so an address typed at sign-up proves nothing. An invitation can therefore only be accepted by a signed-in user whose email matches it **and is verified** (`requireEmailVerificationOnInvitation: true`, plus the same check on `/accept-invitation`). Until email verification or per-company SSO exists, `emailVerified` must be set by the server's owner, so invitations are an admin-assisted flow for now. The `/account` page's "add an existing user" (step 4) still works for accounts that exist.
- **Switch:** no tool switches companies. A token speaks for one company for its whole life; the user reconnects and picks another. `list_my_companies` says so.
- **Remove:** `remove_member` (admin only, not yourself) deletes the membership; the removed person's still-valid token is refused on their very next request, because membership is re-read from D1 on every request.
- **Close a company** (not built yet): stop sign-ins, delete its rows in every tenant database, delete its `org:<orgId>:` KV keys (and later its Durable Objects), and record it in the audit log (step 16).

## 6. Proof: the cross-tenant suite

`test/tenancy/` (run by `npm test`; the D1-only files also run in `npm run test:unit`):

| File | What it tries |
| --- | --- |
| `keys.test.ts` | Keys and object names always start with the company; a part like `x:org:orgB` is refused; envelopes validated |
| `router.test.ts` | Every tenants-row case; unknown tier, bad or shared binding name, missing binding all fail closed |
| `context.test.ts` | Token for a company the user isn't in (signed by this server) → 403; switching to another company at sign-in fails; no tool input names a company or user; an extra `orgId` argument is refused; removed member → refused next call; demoted admin → 403 on every admin tool |
| `invitations.test.ts` | Members can't invite; unverified email can't accept (here and at Better Auth's own endpoint); a verified wrong person gets the same answer as a made-up ID; cross-site and signed-out accepts refused; remove another company's member = same answer as unknown address |
| `settings.test.ts` | Defaults, member can't update, admin update clears and refills `org:<orgId>:settings`, bad values refused |
| `cross-tenant.test.ts` | Shared: markers, guessed order numbers, a query with its `WHERE` removed (RLS still filters every table), planted KV entry of another company, guessed resource URI, removal mid-session, a dedicated row naming a missing binding (fails closed, no fallback). Dedicated: rows only in its own DB, identical tools, no crossing either way, new orders and settings land only in its DB, RLS still applies inside it |

Plus the step 06 suites, extended to the new tables and tools: `data-matrix.test.ts` (every table, every tool), `query-check.test.ts` (every query filters `org_id` itself, now including settings and the router's lookup), `rls-config.test.ts` (12 business tables, all forced; exact grants).

### Results

_Recorded from the run on 2026-12-11; see §8 for what is still owed._

- `npm run test:unit` (no database): **69 passed, 0 failed** (7 files).
- `npm test` (shared test branch `step-07-test` + dedicated test branch `step-07-test-dedicated`): **18 files, 202 tests passed, 0 failed, 0 skipped**, the 6 dedicated-tier tests included.

## 7. Planted-bug check (2026-12-11)

Does the suite actually catch a tenant bug? I planted one bug at a time, ran the tenancy and isolation tests (`test/tenancy/`, `isolation`, `data-matrix`, `query-check`, `rls-config`), then put the file back byte for byte (checked by `git hash-object` against a copy taken first) and re-ran everything green.

| # | Bug planted | Layers left | Result |
| --- | --- | --- | --- |
| 1a | Settings query's `WHERE org_id = $1` replaced by `WHERE $1::text <> ''` ([src/company/settings.ts](src/company/settings.ts)) | RLS only | **114 of 114 passed: not caught.** Users saw no leak (RLS filtered it), but the query check, which reruns each query as a role that bypasses RLS, should have failed. It didn't, because `readSettings` kept only `rows[0]` and company A's row happened to come first. |
| fix | `onlyRow()`: the settings read and the `FOR UPDATE` read throw if more than one row comes back (`org_id` is the primary key, so a second row can only mean a missing filter) | | Fails closed instead of returning whichever company's row is first. |
| 1b | Same bug as 1a, with the fix in place | RLS only | **2 failed** (query check: `get_company_settings` and `update_company_settings`, "more than one row … the org_id filter is missing"). All other tests passed, as expected: RLS still hid B's row from users. |
| 2 | `tenantKey()` dropped the `org:<orgId>` prefix ([src/tenant/keys.ts](src/tenant/keys.ts)) | none for KV | **3 failed**: `keys.test` "starts every key with the company" and "gives two companies different keys", and `cross-tenant.test` "B's cached settings never reach A". |
| 3 | Bug 1 plus the `company_settings` ENABLE, FORCE and policy commented out of migration 0010 (test databases only; global setup rebuilds them every run) | none | **13 failed** across 5 files: `rls-config` (no policy, not forced), `data-matrix` (sees, inserts into and updates B's settings; no company set still sees rows), `query-check` (2), `cross-tenant` (shared WHERE-removed check, B's cached settings, dedicated A/D mix), `settings.test` (2). |

What I learned: with RLS on, a missing `WHERE` is invisible to the user-level tests. Only the query check, run past the policies, shows it, and only if the code doesn't quietly keep the first row. Taking `rows[0]` of a query that should return one row hid the bug, so single-row reads now check that only one row came back.

After restoring: `git diff` showed no plant left (`grep PLANTED` finds nothing), the three files' hashes match the copies taken before planting, and the full `npm test` is green (see §6).

## 8. Databases and what is still to do

Migrations, 2026-12-11:

- Shared `step-07` (the database the `HYPERDRIVE` binding points at): 0010 applied, so 10 applied and 0 pending. It holds two shared-tier companies' rows plus `demo`.
- Enterprise `step-07-enterprise` (the database `HYPERDRIVE_ENTERPRISE` points at): 0001 to 0010 applied to an empty database, so 10 applied and 0 pending. It holds only the `demo` sample rows. 0005's grants were skipped because the step 05 `step05_reader` role doesn't exist there, which is expected.

Still to do:

- The enterprise tenant is **zrsoft's company**. It isn't on the dedicated tier yet, because the company doesn't exist in step 07's sign-in database. Step 07 has a new D1 database, so the company ID from step 06 can't sign in here. Once `admin@zrsoft.com` has signed in to step 07 (which creates the company), run `npm run db:tenant:set-tier -- --org <its step-07 id> --tier dedicated --database ENTERPRISE`, then `npm run db:seed -- ... --database ENTERPRISE` so it has data. Then check that `list_my_companies` reports the `dedicated` tier.
- Before deploying, make both Hyperdrive configs connect as `step06_app`, not as the branch owner. The owner bypasses row-level security, so the Worker must never use it.
