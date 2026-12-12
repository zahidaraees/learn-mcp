Live MCP URL: https://learn-mcp-step-08.zahidaraeesi.workers.dev/mcp

# Step 08 notes

The step 07 multi-tenant server, extended with **search by meaning**. Each company's sales policies are split into one passage per numbered rule. Each passage and each product description is embedded with `@cf/baai/bge-m3` on Workers AI (1,024 dimensions), and the vectors are stored with **pgvector** in the same Neon tables, under the same forced row-level security as the rest of the business data. `search_sales_policy` cites document and line, or **abstains** below a measured threshold. A fixed question set measures retrieval in CI.

## What changed from step 07

| Area | Step 07 | Step 08 |
|---|---|---|
| Migrations | 0001 to 0010 | + `0011_policy_passages_pgvector.sql`: `vector` extension, `policy_documents`, `policy_passages` (`embedding vector(1024)`), and `products.description` plus `description_embedding`, with forced RLS and a `tenant_isolation` policy on both new tables |
| Bindings | D1, KV, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE` | + `AI` (Workers AI) and `EMBEDDER` (`workers-ai` when deployed, `test` in the tests) |
| Tools | 15 | 18: + `search_sales_policy` (read-only), `find_products` (read-only), `add_policy_document` (admins only, needs `company:manage`) |
| Permissions | `sales`, `member`, `settings` | + `policies`: members may read, only admins may update |
| Scripts | migrate, seed, set tier | + `npm run embed` (split, embed, store in one tenant transaction) and `npm run eval:retrieval` |
| Tooling | Wrangler | Cloudflare CLI (`cf` 1.1.0) with the Vite plugin, configured in `cloudflare.config.ts` |
| CI | none | `.github/workflows/step-08.yml`: typecheck, unit tests including the retrieval question set, and `eval:retrieval`. It needs no secrets |

## Setup, in order

1. **Copy and convert:** copied step 07 and converted it from Wrangler to `cf` with `cf migrate`, then renamed everything to `learn-mcp-step-08`.
2. **Cloudflare resources:** D1 `learn-mcp-step-08-auth` (auth migrations applied locally and remotely), KV `learn-mcp-step-08-tenant-cache`, and two Hyperdrive configs (`learn-mcp-step-08` to `step-08`, `learn-mcp-step-08-enterprise` to `step-08-enterprise`). Both connect as `step06_app`, with caching disabled.
3. **Neon:** a new project `mcp-step08` (Postgres 18) with the branches `step-08`, `step-08-enterprise`, `step-08-dev`, `step-08-test` and `step-08-test-dedicated`. Migrations 0001 to 0011 are applied to all of them (`npm run db:migrate:all` shows 11 applied, 0 pending).
4. **Deploy:** `npx cf deploy --secrets-file .env.deploy`, because a brand-new Worker must get `BETTER_AUTH_SECRET` with its first deploy. I deleted `.env.deploy` afterwards.
5. **Two companies:** signed up `company-a` (`Yy9BUanlYnRehsZ7Fhxr2WYS8McKAZkP`) and `company-b` (`Kmgz4NFpmYvjy4m1mFunub9h6SWCxHOg`) on the live server.
6. **Seed and embed:** `npm run db:seed -- --org <id>` for both companies (299 orders and 734 order lines each). Then `npm run embed -- --org <id> --set company-a` and `--set company-b`:
   - A: 16 passages in 3 documents, and 25 products
   - B: 15 passages in 3 documents, and 25 products
   - every vector has 1,024 dimensions
7. **Verification:**
   - **Tests:** 23 files and 252 tests pass on the test branches, including the cross-tenant data matrix and the query check, which cover all three new tools.
   - **Claude** (`claude.png`) and **ChatGPT** (`chatgpt.png`) both gave cited answers and abstained on a question the policies don't cover.
   - **The same question gets each company's own rule:** company A gets **10 percent**, cited as (discounts, line 1), and company B gets **15 percent**, from its own (discounts, line 1).

## Retrieval: question set, numbers and threshold

`evals/retrieval.json` has 12 questions, six per company: five the policies answer, each with its expected document and line, and one off-topic question that must abstain. The questions use a user's own words, not the policy's.

| Embedder | Threshold | Found in top 3 | Correct abstentions | Where it runs |
|---|---|---|---|---|
| `@cf/baai/bge-m3` on Workers AI (the live server) | **0.50** | **10 / 10** | **2 / 2** | `npm run eval:retrieval -- --embedder workers-ai` |
| Offline test embedder (word hashing) | 0.30 | 7 / 10 | 2 / 2 | `npm run eval:retrieval`, and in CI through `npm test` |

**How I chose 0.50.** I swept thresholds from 0.05 to 0.95 with the real model (`--sweep`). Every answer was found and both off-topic questions abstained anywhere from **0.45 to 0.60**:
- The off-topic questions scored at most **0.406** ("cricket match" 0.406, "office wifi password" 0.397).
- The weakest right answer scored **0.618** (b5, "What do we do when an item turns out to be faulty?", (returns, line 3)).
- 0.50 sits in the middle of that gap, with about 0.09 of room above the off-topic questions and 0.12 below the weakest answer.

The minimums CI won't let drop are 10 and 2 for bge-m3, and 7 and 2 for the test embedder.

**A ranking weakness worth knowing.** For a2 ("Can I give a new customer a discount on their first order?") the right rule, (discounts, line 4), came **second at 0.751**, just behind (credit-terms, line 1) at **0.754**. The credit rule also talks about new customers and their first orders. It still counts as found in the top three, and the model gets both rules with their citations. It shows why the tool returns three passages instead of one, and why "found in the top three" is the measure.

**Why the test embedder scores lower.** It only counts shared words, so it misses paraphrases such as "pays late" for "Late payments" (a5), "how long to pay" (b4) and "faulty" for "Faulty items" (b5). It keeps CI offline and deterministic. Retrieval quality is judged with bge-m3.

**Not tuned yet.** `find_products` uses 0.45 with bge-m3, but there is no product question set, so this threshold is only a starting point. In the live test, "fragile items in the post" found Bubble Wrap first.

## Vector index: HNSW and `EXPLAIN`

I measured on the `step-08-test` branch, inside a transaction that was rolled back, so nothing was kept. There were 39 passages across 6 companies, and the busiest company had 19.

| Plan | What Postgres did | Time |
|---|---|---|
| No vector index (today) | Found the company's rows through the primary key `(org_id, document_id, line)`, then sorted those 19 rows by `<=>` | about **11 ms** on the first run (read from disk), about **0.13 ms** once cached |
| With a trial HNSW index (`vector_cosine_ops`) | Ignored the index: a plain scan, filtered by company, then the same sort | 0.13 ms |
| With HNSW, plain scans disabled | Still used the primary key, never the HNSW index | 0.15 ms |

**Decision: no HNSW index for now.** Every search is filtered to one company, and the primary key starts with `org_id`. Postgres therefore only has to sort a few dozen rows, which is exact and well under a millisecond. Even with the index present, the planner rightly ignored it (practice question 9). The trial index took 320 kB for 39 rows.

**When HNSW starts to matter:** when a single company has many thousands of passages and sorting its rows becomes slow. Two things then go together:
- **The index itself.** HNSW is approximate, trading a little exactness for speed.
- **`SET hnsw.iterative_scan = relaxed_order`** (pgvector 0.8 and later). Without it, an HNSW search finds the nearest `ef_search` rows across **all** companies first, and then the company filter removes most of them. A company could get fewer than three passages back, or none, even though it has good matches. Iterative scans keep searching until enough of the company's own rows are found.

The question set would show whether the index loses any answers before I rely on it.

## pgvector grants on Neon

Migration 0011 ends with a loop that grants `EXECUTE` on the vector extension's functions to `step06_app`. On Neon it printed about 120 notices such as `no privileges were granted for "cosine_distance"`, because Neon installs pgvector's functions as `cloud_admin` and `neondb_owner` can't grant on them. This is harmless:
- the functions are already executable by `PUBLIC`
- none of them is `SECURITY DEFINER`
- `step06_app` (`NOBYPASSRLS`) can run `cosine_distance` and the `<=>` operator, as `test/rls-config.test.ts` checks

0011 can't be edited now, because the migration runner checks each applied file's checksum. Its comment saying the connector gets "exactly those" functions isn't accurate on Neon, so this note records that.

## Cost and storage per 1,000 passages

| Item | Estimate |
|---|---|
| Workers AI, embedding 1,000 passages | A rule is about 35 tokens, so about 35,000 tokens. bge-m3 is listed at **$0.012 per million input tokens** (1,075 neurons per million), so about **$0.0004** and **38 neurons**. The free allowance is **10,000 neurons a day**, enough for about 250,000 passages a day. |
| Workers AI, each search | About 15 tokens per question, which is a tiny fraction of a neuron |
| Neon storage, vectors | 1,024 numbers × 4 bytes = about 4 KB per vector, so about **4 MB per 1,000 passages**, plus the text and row overhead |
| Neon storage, HNSW index (if added) | About the same again (the trial was 320 kB for 39 rows), so roughly **4 to 8 MB per 1,000 passages** |

Prices are from Cloudflare's Workers AI pricing page, as read on 2026-12-12.

## Where each secret lives

| Name | Used for | Where it lives |
|---|---|---|
| `HYPERDRIVE` origin | `step-08` as `step06_app` | Cloudflare Hyperdrive config |
| `HYPERDRIVE_ENTERPRISE` origin | `step-08-enterprise` as `step06_app` | Cloudflare Hyperdrive config |
| `BETTER_AUTH_SECRET` | signing sessions and tokens | Worker secret (sent with the first deploy; `.env.deploy` deleted afterwards) |
| `MIGRATION_DATABASE_URL`, `MIGRATION_DATABASE_URL_ENTERPRISE` | migrations, seed and embed (`neondb_owner`) | `.env.migrate` (git-ignored) |
| `WORKERS_AI_ACCOUNT_ID`, `WORKERS_AI_API_TOKEN` | `npm run embed` and the real-model eval (a Workers-AI-only token) | `.env.migrate` (git-ignored) |
| `TEST_DATABASE_URL`, `TEST_DEDICATED_DATABASE_URL` | the test branches | `.dev.vars` (git-ignored) |

## Reflection

- **What I learned:** Keyword-based matching misses natural paraphrases like "pays late" versus "late payments" (where the offline word-overlap embedder only scored 7/10), whereas `@cf/baai/bge-m3` captures semantic meaning across phrasings and cleanly separates real policy matches (lowest score 0.618) from off-topic questions (highest score 0.406), making 0.50 a reliable abstention boundary.
- **What was hard and how I got past it:** The hard part was wiring tenant isolation end-to-end across pgvector search and write tools while migrating to the new Cloudflare CLI (`cf`) and Vite plugin, plus handling Neon's `cloud_admin` function ownership and Postgres 18 `restrict_violation` differences. I got past it by deriving `org_id` strictly from the verified OAuth token inside the Step 06 tenant transaction (`set_config('app.tenant_id', $1, true)`), backing it with forced Row-Level Security (`NOBYPASSRLS` on `step06_app`) and composite foreign keys, and verifying every path with automated cross-tenant tests and live Company A vs. Company B checks.
- **What I will learn next on my own:** Once a tenant grows from ~19 rules to thousands of policy passages, primary-key filtering plus sorting will slow down, so I plan to explore adding an HNSW cosine index with `hnsw.iterative_scan` (to prevent post-filter under-retrieval) and building an evaluation set to tune the `find_products` similarity threshold (`0.45`).

Defence video: <YOUTUBE_LINK>
