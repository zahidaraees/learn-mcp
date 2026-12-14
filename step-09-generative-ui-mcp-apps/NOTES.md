Live MCP URL: https://learn-mcp-step-09.zahidaraeesi.workers.dev/mcp

# Step 09 notes

The step 08 server with **MCP Apps widgets**: an orders table, a sales chart and an order-entry form, built with React and the standard `@modelcontextprotocol/ext-apps` APIs, and served as `ui://stockroom/*` resources.

## Setup, in order

1. **Copy:** copied step 08's tracked files and renamed everything to `learn-mcp-step-09` (`compatibilityDate` 2026-12-14).
2. **Cloudflare resources:** D1 `learn-mcp-step-09-auth` (auth migrations applied locally and remotely) and KV `learn-mcp-step-09-tenant-cache`. One Hyperdrive config, `learn-mcp-step-09`, connecting as `step06_app` with caching disabled (see the decision below).
3. **Neon:** the branches `step-09`, `step-09-dev`, `step-09-enterprise`, `step-09-test` and `step-09-test-dedicated`. The two test branches carry the `__step09_test_database` marker, so `npm test` may reset them.
4. **Deploy & seed:** deployed `learn-mcp-step-09` to Cloudflare Workers and created the production accounts `company-a@example.com` and `company-b@example.com`. Seeded 299 orders each, plus policy and product embeddings, on the `step-09` Neon branch. Verified the React widgets in MCP Inspector, Claude and ChatGPT (`claude.png` and `chatgpt.png`).

## Decision: every company stays on the shared tier in step 09

**What:** `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` both use the same Hyperdrive config (`learn-mcp-step-09`), which points at the shared `step-09` branch. No company is set to `tier = 'dedicated'` in step 09, and `npm run db:tenant:set-tier -- --tier dedicated` is not run.

**Why:** Cloudflare's free plan allows only a few Hyperdrive configs on this account, and the earlier steps' configs (`learn-mcp-step-06`, `learn-mcp-step-07-*`, `learn-mcp-step-08*`) are kept so those steps stay live for grading and demo recordings. That leaves one config for step 09.

**What this does and doesn't change:**
- The tenant router (`src/tenant/router.ts`) is unchanged. A company is sent to `HYPERDRIVE_ENTERPRISE` only if its `tenants` row says `dedicated`, and none does, so every company is read through `HYPERDRIVE` under forced row-level security.
- If a company were set to `dedicated` now, it would be routed to the shared database and see none of its rows, because its data would be in `step-09-enterprise`. So don't change a tier in step 09.
- The dedicated tier is still **tested**: `npm test` runs the dedicated-tier tests against `step-09-test-dedicated` (`TEST_DEDICATED_DATABASE_URL`), so the router and the cross-tenant suite are still proved.
- **To restore it later:** free a Hyperdrive slot, create `learn-mcp-step-09-enterprise` pointing at `step-09-enterprise` as `step06_app` with caching disabled, put its ID in `HYPERDRIVE_ENTERPRISE`, seed and embed that company with `--database ENTERPRISE`, then set its tier.

## Reflection

- **What I learned:** I learned how MCP Apps bundle React UIs with `vite-plugin-singlefile` and `@modelcontextprotocol/ext-apps` into `ui://` resources so tools can render interactive tables, charts, and order forms directly inside Claude and ChatGPT while preserving multi-tenant Row-Level Security.
- **What was hard and how I got past it:** Debugging why local `cf dev` returned empty results was tricky because `channel_binding=require` in the local Hyperdrive connection string caused `workerd` Postgres connections to time out and RLS required `app.tenant_id` in the transaction; removing `channel_binding=require` from the process environment and verifying the seeded 2025 date range resolved it.
- **What I will learn next on my own:** Next, I want to explore how MCP Apps handle bidirectional UI actions and live state updates when users submit forms or filter large datasets across multiple widget views.
