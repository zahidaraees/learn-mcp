// Loads one company's sales policies and embeds its product descriptions (step 08).
//
//   npm run embed -- --org <organization-id> --set company-a
//   npm run embed -- --org <organization-id> --set company-b --database ENTERPRISE   (a dedicated company)
//   npm run embed -- --set company-a --dry-run     split and count only: no network, no database
//
// What it does, for the one company named by --org:
// 1. splits every db/policies/<set>/*.md into one passage per numbered rule;
// 2. embeds the passages and the company's product descriptions with bge-m3 on
//    Workers AI, the SAME model the Worker uses for questions, and checks every
//    vector has 1,024 numbers;
// 3. in ONE transaction with the company set (as every script does since 0009),
//    replaces each document (its version goes up) and stores the product embeddings.
// Running it again replaces the documents; it never duplicates them.
//
// Credentials, from .env.migrate (git-ignored) or your terminal, never printed:
//   MIGRATION_DATABASE_URL (or _<NAME> with --database): the branch OWNER's direct string, as for migrations;
//   WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN: a Cloudflare API token with Workers AI permission.
// The token is deliberately NOT called CLOUDFLARE_API_TOKEN: cf would pick that
// name up and use it for deploys too.
//
// --embedder test uses the offline test embedder instead (for trying the script
// against a test branch). Its vectors are not bge-m3's, so never use it on a
// branch real users search.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { EMBEDDING_MODEL, testEmbedder, toPgVector, workersAiRestEmbedder, type Embedder } from "../src/search/embedding.ts";
import { splitPolicy, type ParsedPolicy } from "../src/search/passages.ts";
import { replacePolicyDocument } from "../src/search/store.ts";
import { loadMigrateEnv, tenantDatabase } from "./tenant-databases.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const orgId = flag("--org");
const set = flag("--set");
const databaseName = flag("--database");
const dryRun = args.includes("--dry-run");
const useTestEmbedder = flag("--embedder") === "test";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const SETS_DIR = join(import.meta.dirname, "..", "db", "policies");
const sets = readdirSync(SETS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
if (!set || !sets.includes(set)) fail(`Usage: npm run embed -- --org <organization-id> --set <${sets.join(" | ")}> [--database <NAME>] [--dry-run]`);

// 1. Split. A badly formatted document stops the run before anything is sent or written.
const documents: { documentId: string; policy: ParsedPolicy }[] = readdirSync(join(SETS_DIR, set))
  .filter((name) => name.endsWith(".md"))
  .sort()
  .map((name) => {
    try {
      return { documentId: basename(name, ".md"), policy: splitPolicy(readFileSync(join(SETS_DIR, set, name), "utf8")) };
    } catch (error) {
      return fail(`${set}/${name}: ${error instanceof Error ? error.message : error}`);
    }
  });
for (const d of documents) console.log(`  ${set}/${d.documentId}: "${d.policy.title}", ${d.policy.rules.length} rules`);
const passageCount = documents.reduce((n, d) => n + d.policy.rules.length, 0);

if (dryRun) {
  console.log(`Dry run: ${documents.length} documents, ${passageCount} passages. Nothing was embedded or written.`);
  process.exit(0);
}
if (!orgId || !/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) fail("Give the company with --org <organization-id> (from the /account page, or the organization table in D1).");

loadMigrateEnv();
let url: string | undefined;
try {
  url = databaseName ? tenantDatabase(databaseName).url : process.env.MIGRATION_DATABASE_URL;
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
if (!url) fail("MIGRATION_DATABASE_URL is not set. See migrate.env.example.");

let embed: Embedder;
if (useTestEmbedder) {
  console.warn("Using the TEST embedder: these vectors are not bge-m3's. Use it only on a test branch.");
  embed = testEmbedder();
} else {
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!accountId || !token) fail("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.migrate (see migrate.env.example).");
  embed = workersAiRestEmbedder(accountId, token);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Database connection error:", error.message));
try {
  await client.connect();

  // The company's product descriptions, read with the company set.
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows: products } = await client.query<{ product_id: number; description: string }>(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [orgId],
  );
  await client.query("COMMIT");
  if (products.length === 0) console.warn(`Company ${orgId} has no described products yet (run npm run db:seed first); only the policies are loaded.`);

  // 2. Embed, outside any transaction: the network calls can take a few seconds.
  console.log(`Embedding ${passageCount} passages and ${products.length} product descriptions with ${useTestEmbedder ? "the test embedder" : EMBEDDING_MODEL}...`);
  const passageVectors = await embed(documents.flatMap((d) => d.policy.rules.map((r) => r.content)));
  const productVectors = await embed(products.map((p) => p.description));

  // 3. Write everything for the company in one transaction.
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const db = {
      orgId,
      query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
        const { rows, rowCount } = await client.query<R>(text, values);
        return { rows, rowCount: rowCount ?? 0 };
      },
    };
    let offset = 0;
    for (const d of documents) {
      const vectors = passageVectors.slice(offset, offset + d.policy.rules.length);
      offset += d.policy.rules.length;
      const stored = await replacePolicyDocument(db, d.documentId, d.policy, vectors, "embed-script");
      console.log(`  stored ${stored.documentId} v${stored.version} (${stored.passages} passages)`);
    }
    if (products.length > 0) {
      await client.query(
        `UPDATE products AS p SET description_embedding = u.embedding::vector
         FROM unnest($2::bigint[], $3::text[]) AS u (product_id, embedding)
         WHERE p.org_id = $1 AND p.product_id = u.product_id`,
        [orgId, products.map((p) => p.product_id), productVectors.map(toPgVector)],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
  console.log(`Done: company ${orgId} has ${documents.length} policy documents and ${products.length} embedded product descriptions.`);
} catch (error) {
  // Messages only: they never contain the connection string or the token.
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
