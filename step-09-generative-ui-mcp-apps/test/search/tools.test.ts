// The search tools end to end (step 08), through the MCP client as Claude and
// ChatGPT call them: signed in, company from the token, every query under forced
// row-level security. The Worker uses the offline test embedder here
// (EMBEDDER=test in vitest.config.ts) and its threshold, so nothing reaches Workers AI.
//
// Two companies get DIFFERENT policies (db/policies/company-a and company-b): A's
// salesperson limit is 10 percent, B's is 15. The same question must get each
// company its own rule, and never the other's.
/// <reference types="vite/client" />
import { beforeAll, describe, expect, it } from "vitest";
import { testEmbedder, toPgVector } from "../../src/search/embedding";
import { splitPolicy } from "../../src/search/passages";
import { THRESHOLDS } from "../../src/search/retrieval";
import { replacePolicyDocument } from "../../src/search/store";
import { AddPolicyDocumentOutput, FindProductsOutput, SearchSalesPolicyOutput } from "../../src/search/tools";
import { newDedicatedUser, newSeededUser, withDedicatedOwnerDb, withOwnerDb } from "../db";
import { addToCompany, connectAs, firstText, getAccessToken, signUp } from "../helpers";
import type { Client } from "pg";

const raw = import.meta.glob("../../db/policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
/** The sample policies of one set, by document ID. */
function policySet(set: "company-a" | "company-b"): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([path]) => path.includes(`/${set}/`))
      .map(([path, text]) => [path.split("/").pop()!.replace(/\.md$/, ""), text]),
  );
}
/** Every rule's text in a set, to spot one company's rule in another's results. */
function rulesOf(set: "company-a" | "company-b"): Set<string> {
  return new Set(Object.values(policySet(set)).flatMap((text) => splitPolicy(text).rules.map((r) => r.content)));
}

/**
 * What npm run embed does, with the test embedder: one company's policies stored
 * and its product descriptions embedded, in one transaction with the company set.
 */
async function loadPolicies(owner: (work: (db: Client) => Promise<void>) => Promise<void>, orgId: string, set: "company-a" | "company-b"): Promise<void> {
  const embed = testEmbedder();
  await owner(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const db = {
      orgId,
      query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
        const { rows, rowCount } = await client.query<R>(text, values);
        return { rows, rowCount: rowCount ?? 0 };
      },
    };
    for (const [documentId, text] of Object.entries(policySet(set))) {
      const policy = splitPolicy(text);
      await replacePolicyDocument(db, documentId, policy, await embed(policy.rules.map((r) => r.content)), "test-fixture");
    }
    const { rows } = await db.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    );
    const vectors = await embed(rows.map((r) => r.description));
    for (const [i, r] of rows.entries()) {
      await db.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [orgId, r.product_id, toPgVector(vectors[i]!)]);
    }
    await client.query("COMMIT");
  });
}

type McpClient = Awaited<ReturnType<typeof connectAs>>;
let a: { orgId: string; client: McpClient };
let b: { orgId: string; client: McpClient };
let memberOfA: McpClient;

const SALESPERSON_LIMIT = "How much discount can a salesperson give without asking anyone?";

async function search(client: McpClient, question: string) {
  const result = await client.callTool({ name: "search_sales_policy", arguments: { question } });
  expect(result.isError, firstText(result)).toBeFalsy();
  return { text: firstText(result), answer: SearchSalesPolicyOutput.parse(result.structuredContent) };
}

beforeAll(async () => {
  const [sa, sb] = await Promise.all([newSeededUser("search-a"), newSeededUser("search-b")]);
  a = { orgId: sa.user.personalOrgId, client: sa.client };
  b = { orgId: sb.user.personalOrgId, client: sb.client };
  await loadPolicies(withOwnerDb, a.orgId, "company-a");
  await loadPolicies(withOwnerDb, b.orgId, "company-b");
  const member = await signUp("search-member");
  await addToCompany(member.id, a.orgId, "member");
  memberOfA = await connectAs(await getAccessToken(member, a.orgId));
}, 120_000);

describe("search_sales_policy", () => {
  it("cites the company's own rule, with document, line and similarity, for a member", async () => {
    const { text, answer } = await search(memberOfA, SALESPERSON_LIMIT);
    expect(answer.abstained).toBe(false);
    expect(answer.threshold).toBe(THRESHOLDS.test.policy);
    expect(answer.passages.length).toBeGreaterThan(0);
    expect(answer.passages.length).toBeLessThanOrEqual(3);
    expect(answer.passages[0]).toMatchObject({ documentId: "discounts", title: "Discounts", line: 1 });
    expect(answer.passages[0]!.content).toContain("up to 10 percent");
    for (const p of answer.passages) expect(p.similarity).toBeGreaterThanOrEqual(answer.threshold);
    // Best first, and the text the model reads carries the citation.
    expect(answer.passages.map((p) => p.similarity)).toEqual([...answer.passages.map((p) => p.similarity)].sort((x, y) => y - x));
    expect(text).toContain("(discounts, line 1)");
  });

  it("answers the same question with each company's own rule", async () => {
    const forB = await search(b.client, SALESPERSON_LIMIT);
    expect(forB.answer.passages[0]).toMatchObject({ documentId: "discounts", line: 1 });
    expect(forB.answer.passages[0]!.content).toContain("up to 15 percent");
  });

  it("abstains, with no passages, on a question the policies don't cover", async () => {
    const { text, answer } = await search(a.client, "What is the office wifi password?");
    expect(answer).toMatchObject({ abstained: true, passages: [] });
    expect(answer.bestSimilarity ?? 0).toBeLessThan(answer.threshold);
    expect(text).toContain("don't cover");
  });

  it("never returns one company's passage to another, whatever the question (cross-tenant)", async () => {
    const onlyB = rulesOf("company-b");
    const onlyA = rulesOf("company-a");
    // The two sets share no rule text, so any overlap below is a leak, not a coincidence.
    expect([...onlyA].filter((r) => onlyB.has(r))).toEqual([]);
    // Questions aimed squarely at B's rules, in B's own words, asked by A (and the other way round).
    const askAboutB = [...onlyB].slice(0, 6);
    const askAboutA = [...onlyA].slice(0, 6);
    for (const question of askAboutB) {
      for (const p of (await search(a.client, question)).answer.passages) expect(onlyB.has(p.content), question).toBe(false);
    }
    for (const question of askAboutA) {
      for (const p of (await search(b.client, question)).answer.passages) expect(onlyA.has(p.content), question).toBe(false);
    }
  }, 120_000);

  it("refuses a question that is too short, and any extra argument such as a company ID", async () => {
    expect((await a.client.callTool({ name: "search_sales_policy", arguments: { question: "hi" } })).isError).toBe(true);
    const extra = await a.client.callTool({ name: "search_sales_policy", arguments: { question: SALESPERSON_LIMIT, orgId: b.orgId } });
    expect(extra.isError).toBe(true);
  });

  it("abstains for a company that has no policies yet, instead of failing", async () => {
    const empty = await newSeededUser("search-empty");
    const result = await empty.client.callTool({ name: "search_sales_policy", arguments: { question: SALESPERSON_LIMIT } });
    expect(result.isError, firstText(result)).toBeFalsy();
    expect(SearchSalesPolicyOutput.parse(result.structuredContent)).toMatchObject({ abstained: true, passages: [], bestSimilarity: null });
    await empty.client.close();
  });
});

describe("find_products", () => {
  it("finds the company's product for a need described in other words", async () => {
    const result = await memberOfA.callTool({ name: "find_products", arguments: { need: "clear tape for sealing cartons" } });
    expect(result.isError, firstText(result)).toBeFalsy();
    const found = FindProductsOutput.parse(result.structuredContent);
    expect(found.matches[0]).toMatchObject({ name: "Packing Tape 48mm" });
    expect(found.matches.length).toBeLessThanOrEqual(5);
    for (const m of found.matches) expect(m.similarity).toBeGreaterThanOrEqual(found.threshold);
  });

  it("returns nothing, and says so, when the catalog has nothing for the need", async () => {
    const result = await a.client.callTool({ name: "find_products", arguments: { need: "turbocharged racing motorbike tyres" } });
    const found = FindProductsOutput.parse(result.structuredContent);
    expect(found.matches).toEqual([]);
    expect(found.message).toContain("Nothing in the catalog");
  });

  it("tells the model how to recover when no descriptions are embedded yet", async () => {
    const fresh = await newSeededUser("products-unembedded");
    const found = FindProductsOutput.parse(
      (await fresh.client.callTool({ name: "find_products", arguments: { need: "clear tape for sealing cartons" } })).structuredContent,
    );
    expect(found.matches).toEqual([]);
    expect(found.message).toContain("npm run embed");
    await fresh.client.close();
  });

  it("only ever returns the signed-in company's products (cross-tenant)", async () => {
    // A product that exists only in B, with a description that matches the need word for word.
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
      const [vector] = await testEmbedder()(["Cold storage freezer packs that keep chilled goods cold."]);
      await db.query(
        `INSERT INTO products (org_id, product_id, sku, name, category_id, list_price, description, description_embedding)
         VALUES ($1, 800001, 'B-COLD-PACK', 'B only freezer packs', 1, 50, 'Cold storage freezer packs that keep chilled goods cold.', $2::vector)`,
        [b.orgId, toPgVector(vector!)],
      );
      await db.query("COMMIT");
    });
    const forA = FindProductsOutput.parse(
      (await a.client.callTool({ name: "find_products", arguments: { need: "cold storage freezer packs that keep chilled goods cold" } })).structuredContent,
    );
    expect(JSON.stringify(forA)).not.toContain("B-COLD-PACK");
    const forB = FindProductsOutput.parse(
      (await b.client.callTool({ name: "find_products", arguments: { need: "cold storage freezer packs that keep chilled goods cold" } })).structuredContent,
    );
    expect(forB.matches[0]).toMatchObject({ sku: "B-COLD-PACK" });
  });
});

describe("add_policy_document", () => {
  const SECURITY = "# Warehouse security\n1. Visitors must sign in at the front desk and wear a visitor badge.\n2. Only staff may enter the stock room.";

  it("is for admins only: a member gets a 403 and nothing is stored", async () => {
    const result = await memberOfA.callTool({ name: "add_policy_document", arguments: { documentId: "security", text: SECURITY } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("403 Forbidden");
    const { answer } = await search(memberOfA, "Where do visitors sign in and get a visitor badge?");
    expect(answer.passages.map((p) => p.documentId)).not.toContain("security");
  });

  it("lets an admin add a document that search finds at once, for that company only", async () => {
    const added = await a.client.callTool({ name: "add_policy_document", arguments: { documentId: "security", text: SECURITY } });
    expect(added.isError, firstText(added)).toBeFalsy();
    expect(AddPolicyDocumentOutput.parse(added.structuredContent)).toEqual({ documentId: "security", title: "Warehouse security", version: 1, passages: 2 });

    const { answer } = await search(memberOfA, "Where do visitors sign in and get a visitor badge?");
    expect(answer.passages[0]).toMatchObject({ documentId: "security", line: 1 });
    // B has no security document, and A's must not show up for B.
    const forB = await search(b.client, "Where do visitors sign in and get a visitor badge?");
    expect(forB.answer.passages.map((p) => p.documentId)).not.toContain("security");
  });

  it("replaces every old rule and bumps the version when the same document ID is sent again", async () => {
    await a.client.callTool({ name: "add_policy_document", arguments: { documentId: "parking", text: "# Parking\n1. Staff park in bay C.\n2. Visitors park in bay A." } });
    const replaced = await a.client.callTool({ name: "add_policy_document", arguments: { documentId: "parking", text: "# Parking\n1. Everyone parks in bay D now." } });
    expect(AddPolicyDocumentOutput.parse(replaced.structuredContent)).toMatchObject({ version: 2, passages: 1 });
    // What is stored now: only the new rule, at version 2 (read as the owner, for this company only).
    const stored = await withOwnerDb((db) =>
      db.query<{ line: number; content: string; version: number }>(
        `SELECT p.line, p.content, d.version FROM policy_passages p
         JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
         WHERE p.org_id = $1 AND p.document_id = 'parking' ORDER BY p.line`,
        [a.orgId],
      ),
    );
    expect(stored.rows).toEqual([{ line: 1, content: "Everyone parks in bay D now.", version: 2 }]);
  });

  it("explains a badly formatted document or ID instead of storing it", async () => {
    const noRules = await a.client.callTool({ name: "add_policy_document", arguments: { documentId: "notes", text: "# Notes\nJust some prose, no numbered rules." } });
    expect(noRules.isError).toBe(true);
    expect(firstText(noRules)).toContain("wasn't stored");
    const badId = await a.client.callTool({ name: "add_policy_document", arguments: { documentId: "Bad ID!", text: SECURITY } });
    expect(badId.isError).toBe(true);
    const extra = await a.client.callTool({ name: "add_policy_document", arguments: { documentId: "security", text: SECURITY, orgId: b.orgId } });
    expect(extra.isError).toBe(true);
  });
});

describe("the dedicated tier (step 07)", () => {
  it("searches a dedicated company's own database, and stores its documents there, not in the shared one", async () => {
    const { user, client } = await newDedicatedUser("search-dedicated");
    const orgId = user.personalOrgId;
    await loadPolicies(withDedicatedOwnerDb, orgId, "company-b");

    const { answer } = await search(client, SALESPERSON_LIMIT);
    expect(answer.passages[0]!.content).toContain("up to 15 percent");

    const added = await client.callTool({ name: "add_policy_document", arguments: { documentId: "security", text: "# Security\n1. Visitors sign in at reception." } });
    expect(added.isError, firstText(added)).toBeFalsy();
    const count = (db: Client) =>
      db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'security'", [orgId]).then((r) => r.rows[0]!.n);
    expect(await withDedicatedOwnerDb(count)).toBe(1);
    expect(await withOwnerDb(count)).toBe(0);
    await client.close();
  }, 120_000);
});
