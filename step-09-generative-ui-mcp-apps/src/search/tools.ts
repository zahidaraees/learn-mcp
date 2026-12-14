// The search tools (step 08):
// - search_sales_policy  the company's policy passages nearest to a question, cited, or an abstention
// - find_products        the company's products whose descriptions match a need, by meaning
// - add_policy_document  create or replace a policy document (admins only)
//
// None takes a company or user ID: the company is the one the verified token
// speaks for, and every query runs in that company's transaction (forTenant via
// the tenant router), under forced row-level security.
//
// Embedding happens BEFORE the transaction: it is a network call to Workers AI,
// and a database transaction shouldn't stay open while it waits.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { toolAccessError } from "../auth/guard";
import { DatabaseNotConfiguredError } from "../db/tenant";
import type { Tenant } from "../tenant/context";
import { TenantRouteError, type TenantData } from "../tenant/router";
import { EmbeddingError, type Embedder } from "./embedding";
import { POLICY_LIMITS, PolicyFormatError, splitPolicy } from "./passages";
import { decidePolicyAnswer, POLICY_TOP_K, PRODUCT_TOP_K, type Thresholds } from "./retrieval";
import { nearestPassages, nearestProducts } from "./search";
import { DOCUMENT_ID, replacePolicyDocument } from "./store";

// --- schemas (strictObject: an extra argument, say a company ID, is refused, not ignored) ---

export const SearchSalesPolicyInput = z.strictObject({
  question: z
    .string()
    .trim()
    .min(3)
    .max(500)
    .describe("The user's policy question in their own words, for example \"can I give a new customer 15% off?\"."),
});

const Passage = z.object({
  documentId: z.string().describe("The policy document, for the citation, such as discounts."),
  title: z.string().describe("The document's title."),
  line: z.number().int().describe("The rule's number in the document, for the citation."),
  content: z.string().describe("The rule, word for word."),
  similarity: z.number().describe("How close in meaning to the question, from 0 to 1 (1 - cosine distance)."),
});

export const SearchSalesPolicyOutput = z.object({
  abstained: z.boolean().describe("True when no passage was close enough: the policies don't cover the question."),
  passages: z.array(Passage).max(POLICY_TOP_K).describe("Up to three passages, best first. Empty when abstained."),
  message: z.string().describe("How to use the result: cite (document, line), or say the policies don't cover it."),
  threshold: z.number().describe("The lowest similarity accepted as an answer."),
  bestSimilarity: z.number().nullable().optional().describe("When abstained: the best similarity found, below the threshold."),
});

export const FindProductsInput = z.strictObject({
  need: z
    .string()
    .trim()
    .min(3)
    .max(300)
    .describe("What the customer needs, in plain words, for example \"something to keep parcels from breaking\"."),
});

export const FindProductsOutput = z.object({
  matches: z
    .array(
      z.object({
        productId: z.number().int(),
        sku: z.string(),
        name: z.string(),
        category: z.string(),
        listPrice: z.number().describe("Today's list price, in the company's currency."),
        description: z.string().describe("The product description the match is based on."),
        similarity: z.number().describe("How close in meaning to the need, from 0 to 1."),
      }),
    )
    .max(PRODUCT_TOP_K)
    .describe("Up to five products, best first. Empty when nothing in the catalog is close enough."),
  message: z.string(),
  threshold: z.number(),
});

export const AddPolicyDocumentInput = z.strictObject({
  documentId: z
    .string()
    .regex(DOCUMENT_ID)
    .describe("A short name for the document, used in citations: lower case letters, digits and dashes, such as discounts or returns."),
  text: z
    .string()
    .min(1)
    .max(POLICY_LIMITS.maxDocumentChars)
    .describe('The whole document: a "# Title" line, then one numbered rule per line ("1. ...", "2. ..."). Each rule becomes one passage.'),
});

export const AddPolicyDocumentOutput = z.object({
  documentId: z.string(),
  title: z.string(),
  version: z.number().int().describe("1 for a new document; one more than before when it replaced one."),
  passages: z.number().int().describe("How many rules were stored, one passage each."),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export interface SearchToolDeps {
  tenant: Tenant;
  data: TenantData;
  embed: Embedder;
  thresholds: Thresholds;
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** A recoverable message for problems the user can act on; a generic one with an error ID otherwise. */
function failure(tool: string, tenant: Tenant, error: unknown): CallToolResult {
  if (error instanceof DatabaseNotConfiguredError) {
    return errorResult("The company database isn't connected on this server yet. Tell the user to ask the server's owner to set up Hyperdrive.");
  }
  if (error instanceof TenantRouteError) {
    return errorResult(`This company's database can't be reached right now (${error.message}). Ask the server's owner to check its configuration.`);
  }
  const errorId = randomUUID();
  // Who, which tool and which request; never the question, the document or the database's message.
  console.error(JSON.stringify({ tool, errorId, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, name: (error as Error)?.name }));
  if (error instanceof EmbeddingError) {
    return errorResult(`The search service couldn't process that just now. Try again in a moment. (Error ID ${errorId})`);
  }
  return errorResult(`That couldn't be done just now. Try again in a moment. (Error ID ${errorId})`);
}

export function registerSearchTools(server: McpServer, deps: SearchToolDeps): void {
  const { tenant, data, embed, thresholds } = deps;

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Search the user's company's own sales policies (discounts, returns, credit terms and any document an admin added) " +
        "by meaning, for a question in the user's own words. Returns up to three rules, each with its document and line: " +
        "answer ONLY from them and cite each rule you use as (document, line). If abstained is true, the policies don't " +
        "cover the question: say so plainly and suggest asking a manager, and don't answer from general knowledge. " +
        "Use it for policy and rule questions, not for sales figures (use the sales tools for those).",
      inputSchema: SearchSalesPolicyInput,
      outputSchema: SearchSalesPolicyOutput,
      annotations: READ_ONLY,
    },
    async ({ question }): Promise<CallToolResult> => {
      const denied = toolAccessError(tenant, "search_sales_policy");
      if (denied) return denied;
      try {
        const [vector] = await embed([question]);
        const ranked = await data.run((db) => nearestPassages(db, vector!, POLICY_TOP_K));
        const answer = decidePolicyAnswer(ranked, thresholds.policy);
        const text = answer.abstained
          ? `No policy passage is close enough to answer this (best similarity ${answer.bestSimilarity ?? "none"}, threshold ${thresholds.policy}). ${answer.message}`
          : `${answer.passages.map((p, i) => `${i + 1}. (${p.documentId}, line ${p.line}) ${p.content} [similarity ${p.similarity}]`).join("\n")}\n${answer.message}`;
        return { content: [{ type: "text", text }], structuredContent: { ...answer, threshold: thresholds.policy } };
      } catch (error) {
        return failure("search_sales_policy", tenant, error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by need",
      description:
        "Find products in the user's company's catalog whose descriptions match a need described in plain words, such as " +
        "\"something to protect fragile goods in the post\", when the user doesn't know the product's name. Returns up to five " +
        "products with their price. Mention only products it returns, by name and SKU. If it returns none, say the catalog " +
        "has nothing for that need rather than suggesting an unrelated product. To look a product up by name or SKU, use " +
        "list_products instead.",
      inputSchema: FindProductsInput,
      outputSchema: FindProductsOutput,
      annotations: READ_ONLY,
    },
    async ({ need }): Promise<CallToolResult> => {
      const denied = toolAccessError(tenant, "find_products");
      if (denied) return denied;
      try {
        const [vector] = await embed([need]);
        const { matches, embedded } = await data.run((db) => nearestProducts(db, vector!, PRODUCT_TOP_K));
        const kept = matches.filter((m) => m.similarity >= thresholds.product);
        let message: string;
        if (embedded === 0) {
          message = "No product descriptions have been embedded for this company yet, so search by meaning can't run. Use list_products, and tell the user to ask the server's owner to run npm run embed.";
        } else if (kept.length === 0) {
          message = "Nothing in the catalog matches that need closely enough. Say so; don't suggest an unrelated product.";
        } else {
          message = "Products whose descriptions match the need, best first. Mention them by name and SKU.";
        }
        const text = kept.length
          ? `${kept.map((m) => `${m.name} (${m.sku}, ${m.category}, list price ${m.listPrice}) [similarity ${m.similarity}]: ${m.description}`).join("\n")}\n${message}`
          : message;
        return { content: [{ type: "text", text }], structuredContent: { matches: kept, message, threshold: thresholds.product } };
      } catch (error) {
        return failure("find_products", tenant, error);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a sales policy document to the user's company, or replace the one with the same documentId. The text must start " +
        "with a \"# Title\" line followed by numbered rules (\"1. ...\"); each rule becomes one searchable passage, cited by its " +
        "number. Replacing a document removes all its old rules. Only company admins may use it; for anyone else it returns a " +
        "403 Forbidden error, so explain that instead of retrying. Show the user the document and confirm before calling it.",
      inputSchema: AddPolicyDocumentInput,
      outputSchema: AddPolicyDocumentOutput,
      // It replaces the previous version, so it is destructive; calling it twice bumps the version twice.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ documentId, text }): Promise<CallToolResult> => {
      const denied = toolAccessError(tenant, "add_policy_document");
      if (denied) return denied;
      let policy;
      try {
        policy = splitPolicy(text);
      } catch (error) {
        if (error instanceof PolicyFormatError) return errorResult(`The document wasn't stored: ${error.message}`);
        return failure("add_policy_document", tenant, error);
      }
      try {
        const vectors = await embed(policy.rules.map((r) => r.content));
        const stored = await data.run((db) => replacePolicyDocument(db, documentId, policy, vectors, tenant.userId), { mode: "write" });
        const verb = stored.version === 1 ? "Added" : `Replaced (now version ${stored.version})`;
        return {
          content: [{ type: "text", text: `${verb} "${stored.title}" as ${stored.documentId}, with ${stored.passages} rules. search_sales_policy can find them now.` }],
          structuredContent: stored,
        };
      } catch (error) {
        return failure("add_policy_document", tenant, error);
      }
    },
  );
}
