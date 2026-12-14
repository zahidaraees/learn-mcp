// The query check: does every tool query filter on org_id ITSELF?
//
// The data matrix can't tell. If a query forgets `WHERE org_id = $1`, row-level
// security still hides the other companies' rows, so the matrix sees nothing
// wrong. The bug is real all the same: the day a policy is dropped, a table is
// added without one, or the query runs as a role with BYPASSRLS, it leaks.
//
// So this test runs every tool's queries twice for company A, through the same
// forTenant code:
//   1. as step06_app, through HYPERDRIVE: the policies filter the rows;
//   2. as the test branch's owner, which has BYPASSRLS on Neon: the policies
//      don't apply, so only the query's own org_id filter keeps other
//      companies out.
// The answers must be identical. A query that relies on the policy alone
// returns more rows (or bigger totals) in the second run, and fails here.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantDb } from "../src/db/tenant";
import { listCustomers, listProducts } from "../src/sales/catalog";
import { compareDesigns } from "../src/sales/compare";
import { describeSchema } from "../src/sales/describe";
import { CreateOrderInput, GetSalesSummaryInput, ListCustomersInput, ListOrdersInput, ListProductsInput, SUMMARY_GROUPS } from "../src/sales/order-schemas";
import { createOrder, getOrder, listOrders } from "../src/sales/orders";
import { answerQuestion } from "../src/sales/questions";
import { BUSINESS_QUESTIONS, COMPARISONS, type BusinessQuestion, type Comparison } from "../src/sales/schemas";
import { salesSummary } from "../src/sales/summary";
import { TOOL_ACCESS } from "../src/auth/permissions";
import { readSettings, updateSettings } from "../src/company/settings";
import { createTenantData, type TenantData } from "../src/tenant/router";
import { testEmbedder } from "../src/search/embedding";
import { splitPolicy } from "../src/search/passages";
import { nearestPassages, nearestProducts } from "../src/search/search";
import { replacePolicyDocument } from "../src/search/store";
import { withOwnerDb } from "./db";
import { twoCompanies, type Company } from "./two-companies";

let a: Company;
// Step 08: a question's vector for the search queries (the test embedder: no network).
let question: number[];

beforeAll(async () => {
  ({ a } = await twoCompanies());
  [question] = await testEmbedder()(["what discount may a salesperson give"]);
});

class Rollback extends Error {
  constructor(readonly value: unknown) {
    super("rollback");
  }
}

/** Runs `work` for company A, once with the policies and once past them, and returns both answers. */
async function bothWays<T>(work: (db: TenantDb) => Promise<T>, mode: "read" | "write" = "read"): Promise<{ withPolicies: T; pastPolicies: T }> {
  const run = async (connectionString: string): Promise<T> => {
    if (mode === "read") return forTenant({ hyperdrive: { connectionString }, orgId: a.orgId }, work);
    // A write is made, read back, then rolled back, so the check leaves nothing behind.
    try {
      await forTenant({ hyperdrive: { connectionString }, orgId: a.orgId }, async (db) => {
        throw new Rollback(await work(db));
      }, { mode: "write" });
    } catch (error) {
      if (error instanceof Rollback) return error.value as T;
      throw error;
    }
    throw new Error("unreachable");
  };
  return { withPolicies: await run(env.HYPERDRIVE.connectionString), pastPolicies: await run(env.TEST_DATABASE_URL) };
}

/** Every query the tools run, by tool, with the inputs the tools would pass. */
/** A TenantData that runs everything on the transaction it is given, so a tool function can be checked both ways. */
function onThisTransaction(db: TenantDb): TenantData {
  return { run: (work) => work(db), route: async () => ({ tier: "shared", binding: "HYPERDRIVE" }) };
}

function toolQueries(): Array<[string, (db: TenantDb) => Promise<unknown>]> {
  const questions = Object.keys(BUSINESS_QUESTIONS) as BusinessQuestion[];
  const comparisons = Object.keys(COMPARISONS) as Comparison[];
  return [
    ["describe_schema", (db) => describeSchema(db, db.orgId)],
    ...questions.map((q): [string, (db: TenantDb) => Promise<unknown>] => [
      `answer_business_question ${q}`,
      (db) => answerQuestion(db, db.orgId, { question: q, limit: 25 }),
    ]),
    ...comparisons.map((c): [string, (db: TenantDb) => Promise<unknown>] => [`compare_designs ${c}`, (db) => compareDesigns(db, db.orgId, c)]),
    ["list_orders", (db) => listOrders(db, ListOrdersInput.parse({ limit: 50 }))],
    ["list_orders by customer and product", (db) => listOrders(db, ListOrdersInput.parse({ customerId: 1, productId: 2 }))],
    [
      "list_orders page 2",
      async (db) => {
        const first = await listOrders(db, ListOrdersInput.parse({ limit: 5 }));
        return listOrders(db, ListOrdersInput.parse({ limit: 5, cursor: first.nextCursor }));
      },
    ],
    ["get_order", (db) => getOrder(db, "SO-2025-0001")],
    ["list_customers", (db) => listCustomers(db, ListCustomersInput.parse({ limit: 50 }))],
    ["list_customers search", (db) => listCustomers(db, ListCustomersInput.parse({ search: "Traders" }))],
    ["list_products", (db) => listProducts(db, ListProductsInput.parse({ limit: 50 }))],
    ["list_products search", (db) => listProducts(db, ListProductsInput.parse({ search: "Paper" }))],
    // Step 07: settings, read without the KV cache so the query itself is what's compared.
    ["get_company_settings", (db) => readSettings(onThisTransaction(db), undefined, { orgId: db.orgId })],
    // Step 08: the search queries. Both companies have passages (two-companies.ts), so a
    // search that forgot its org_id filter would return B's passage past the policies.
    ["search_sales_policy", (db) => nearestPassages(db, question, 10)],
    ["find_products", (db) => nearestProducts(db, question, 10)],
    // Step 09: open_order_form runs exactly list_customers' and list_products' queries (one page each).
    [
      "open_order_form",
      async (db) => [await listCustomers(db, ListCustomersInput.parse({ limit: 50 })), await listProducts(db, ListProductsInput.parse({ limit: 50 }))],
    ],
    ...SUMMARY_GROUPS.map((g): [string, (db: TenantDb) => Promise<unknown>] => [
      `get_sales_summary ${g}`,
      (db) => salesSummary(db, GetSalesSummaryInput.parse({ groupBy: g, top: 24 })),
    ]),
  ];
}

describe("query check: every tool query filters on org_id itself", () => {
  it("runs the second pass as a role that really does bypass row-level security", async () => {
    // Without this, the check would pass trivially: both runs would be filtered.
    const { rows } = await withOwnerDb((db) =>
      db.query<{ bypass: boolean }>("SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user"),
    );
    expect(rows[0]!.bypass, "TEST_DATABASE_URL's role must have BYPASSRLS (neondb_owner on Neon does)").toBe(true);
    const seen = await withOwnerDb((db) => db.query<{ n: number }>("SELECT count(DISTINCT org_id)::int AS n FROM customers"));
    expect(seen.rows[0]!.n, "other companies' rows exist, so a missing filter would show").toBeGreaterThan(1);
  });

  it("covers every tool that reads Neon (the member tools and list_my_companies read D1)", () => {
    const d1Only = new Set(["list_company_members", "list_my_companies", "invite_member", "remove_member"]);
    const covered = new Set([...toolQueries().map(([name]) => name.split(" ")[0]), "create_order", "update_company_settings", "add_policy_document"]);
    expect(Object.keys(TOOL_ACCESS).filter((t) => !d1Only.has(t) && !covered.has(t))).toEqual([]);
  });

  it("update_company_settings: the same settings with and without row-level security", async () => {
    const { withPolicies, pastPolicies } = await bothWays(
      (db) => updateSettings(onThisTransaction(db), undefined, { orgId: db.orgId, userId: a.user.id }, { currency: "USD", salesThreshold: 1234.5 }),
      "write",
    );
    const comparable = (r: Awaited<ReturnType<typeof updateSettings>>) => ({ ...r, settings: { ...r.settings, updatedAt: null } });
    expect(comparable(pastPolicies)).toEqual(comparable(withPolicies));
    expect(withPolicies.settings).toMatchObject({ currency: "USD", salesThreshold: 1234.5 });
  });

  it("the tenant router's tier lookup: the same route with and without row-level security", async () => {
    // Another company on the dedicated tier: a lookup that forgot its org_id filter would pick its row up past the policies.
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', 'query-check-other', true)");
      await db.query(
        "INSERT INTO tenants (org_id, tier, database_binding) VALUES ('query-check-other', 'dedicated', 'HYPERDRIVE_ENTERPRISE') ON CONFLICT (org_id) DO NOTHING",
      );
      await db.query("COMMIT");
    });
    const withPolicies = await createTenantData({ HYPERDRIVE: env.HYPERDRIVE }, a.orgId).route();
    const pastPolicies = await createTenantData({ HYPERDRIVE: { connectionString: env.TEST_DATABASE_URL } }, a.orgId).route();
    expect(pastPolicies).toEqual(withPolicies);
    expect(withPolicies).toEqual({ tier: "shared", binding: "HYPERDRIVE" });
  });

  for (const [name, work] of toolQueries()) {
    it(`${name}: the same answer with and without row-level security`, async () => {
      const { withPolicies, pastPolicies } = await bothWays(work);
      expect(pastPolicies).toEqual(withPolicies);
    });
  }

  it("add_policy_document: the same stored document with and without row-level security", async () => {
    const policy = splitPolicy("# Discounts\n1. Up to 10 percent.\n2. Never above 20 percent.");
    const vectors = await testEmbedder()(policy.rules.map((r) => r.content));
    const { withPolicies, pastPolicies } = await bothWays(async (db) => {
      const stored = await replacePolicyDocument(db, "discounts", policy, vectors, a.user.id);
      // Read back what the company now has: a DELETE or INSERT that forgot org_id would show here.
      const { rows } = await db.query("SELECT org_id, document_id, line, content FROM policy_passages WHERE org_id = $1 ORDER BY document_id, line", [db.orgId]);
      return { stored, rows };
    }, "write");
    expect(pastPolicies).toEqual(withPolicies);
    expect(withPolicies.stored).toMatchObject({ documentId: "discounts", version: 2, passages: 2 });
  });

  it("create_order: the same order with and without row-level security", async () => {
    const input = CreateOrderInput.parse({ customerId: 1, items: [{ productId: 1, quantity: 2 }, { productId: 3, quantity: 1 }], orderDate: "2025-06-15" });
    const { withPolicies, pastPolicies } = await bothWays((db) => createOrder(db, a.user.id, input), "write");
    // The new IDs differ between the two runs; everything else must match.
    const comparable = (r: Awaited<ReturnType<typeof createOrder>>) => ({ ...r.order, orderId: 0, orderRef: "", recordedAt: null });
    expect(comparable(pastPolicies)).toEqual(comparable(withPolicies));
  });
});
