// The data matrix (book lesson 19.12): act as company A against EVERY business
// table and EVERY tool, and find nothing of company B's.
//
// Two layers:
// 1. The database, as the connector role step06_app with A's company set: read,
//    insert, update and delete B's rows in every table the catalog lists.
// 2. The tools, through MCP as a signed-in member of A: every tool that
//    tools/list shows, with arguments that aim at B's rows.
// Each layer also checks the allowed path (A sees its own rows), because a
// query that ran outside forTenant fails closed and returns NOTHING: without a
// positive check, that bug would look like perfect isolation.
//
// NOTES.md records the bugs planted to prove this test can fail.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateOrderOutput, GetOrderOutput, ListCustomersOutput, ListOrdersOutput } from "../src/sales/order-schemas";
import { AnswerBusinessQuestionOutput } from "../src/sales/schemas";
import { withOwnerDb } from "./db";
import { firstText } from "./helpers";
import { B_ONLY, bSecrets, NOBODY, twoCompanies, type Company } from "./two-companies";

let a: Company;
let b: Company;
// One connection each for the database-layer probes, opened once. Each probe
// still runs in its own transaction (company set, then always rolled back), as
// a pooled connection would serve it, so nothing about what is checked changes;
// only the ~2 s TLS connect per statement is gone (step 08 has 14 tables to probe).
let appDb: Client;
let ownerDb: Client;

async function open(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  return client;
}

beforeAll(async () => {
  ({ a, b } = await twoCompanies());
  [appDb, ownerDb] = await Promise.all([open(env.HYPERDRIVE.connectionString), open(env.TEST_DATABASE_URL)]);
});
afterAll(async () => {
  await a.client.close();
  await b.client.close();
  await appDb.end().catch(() => {});
  await ownerDb.end().catch(() => {});
});

/** Every business table, from the catalog: a table added later is in the matrix automatically. */
async function businessTables(): Promise<string[]> {
  const { rows } = await withOwnerDb((db) =>
    db.query<{ name: string }>(
      `SELECT n.nspname || '.' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging') ORDER BY 1`,
    ),
  );
  return rows.map((r) => r.name);
}

type Outcome = { ok: true; rowCount: number; rows: Array<Record<string, unknown>> } | { ok: false; code: string; message: string };

/** Runs one statement as step06_app, with `tenant` set (or none), in a transaction that is always rolled back. */
async function asApp(tenant: string | null, sql: string, values: unknown[] = []): Promise<Outcome> {
  await appDb.query("BEGIN");
  try {
    if (tenant !== null) await appDb.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    const result = await appDb.query(sql, values);
    return { ok: true, rowCount: result.rowCount ?? 0, rows: result.rows };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { ok: false, code: e.code ?? "?", message: e.message ?? "" };
  } finally {
    await appDb.query("ROLLBACK");
  }
}

/** Refused: by a missing privilege or by the policy (both are SQLSTATE 42501, insufficient_privilege). */
const refused = (o: Outcome) => !o.ok && o.code === "42501";

/** A row of `table` that belongs to B, changed so it collides with nothing (so only a privilege or the policy can refuse it). */
async function freshRowOfB(table: string): Promise<string> {
  // B's own row if it has one; otherwise any row (the staging walkthrough tables hold the demo's only), given to B.
  const { rows } = await ownerDb.query<{ row: Record<string, unknown> }>(
    `SELECT to_jsonb(t) AS row FROM ${table} AS t ORDER BY (org_id = $1) DESC LIMIT 1`,
    [b.orgId],
  );
  expect(rows[0], `${table} has a row to copy`).toBeDefined();
  const row = { ...rows[0]!.row, org_id: b.orgId };
  if (table === "public.orders") Object.assign(row, { order_id: 900_100, order_ref: "MATRIX-PROBE", idempotency_key: null });
  if (table === "public.order_items") Object.assign(row, { order_id: B_ONLY.orderId, product_id: 2 });
  return JSON.stringify(row);
}

// Each database-layer test loops over all 14 business tables, about 150 round trips
// to Neon. Over a slow link (~250 ms each) that passes the default 30 s, so these
// tests get a longer limit. What they check is unchanged.
const DB_LAYER_LIMIT = 180_000;

describe("data matrix, database layer: step06_app acting as A", () => {
  it("sees none of B's rows in any table, and all of its own", async () => {
    for (const table of await businessTables()) {
      const theirs = await asApp(a.orgId, `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [b.orgId]);
      // No SELECT right at all is also "can't see".
      if (refused(theirs)) continue;
      expect(theirs, table).toMatchObject({ ok: true, rows: [{ n: 0 }] });

      const all = await asApp(a.orgId, `SELECT count(*)::int AS n FROM ${table}`);
      const own = await ownerDb.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId]);
      expect(all, `${table}: A should see exactly its own rows`).toMatchObject({ ok: true, rows: [{ n: own.rows[0]!.n }] });
      expect(own.rows[0]!.n, `${table}: A has rows to see`).toBeGreaterThan(0);
    }
  }, DB_LAYER_LIMIT);

  it("can't insert a row for B into any table (WITH CHECK)", async () => {
    for (const table of await businessTables()) {
      const outcome = await asApp(a.orgId, `INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [
        await freshRowOfB(table),
      ]);
      expect(refused(outcome), `${table}: ${JSON.stringify(outcome)}`).toBe(true);
    }
  }, DB_LAYER_LIMIT);

  it("can't update, delete or move B's rows, or move its own rows to B", async () => {
    for (const table of await businessTables()) {
      for (const sql of [
        `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`,
        `DELETE FROM ${table} WHERE org_id = $1`,
      ]) {
        const outcome = await asApp(a.orgId, sql, [b.orgId]);
        expect(refused(outcome) || (outcome.ok && outcome.rowCount === 0), `${table}: ${sql}`).toBe(true);
      }
      const move = await asApp(a.orgId, `UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [b.orgId, a.orgId]);
      expect(refused(move) || (move.ok && move.rowCount === 0), `${table}: move to B`).toBe(true);
    }
  }, DB_LAYER_LIMIT);

  it("with no company set, sees nothing and writes nothing (fails closed)", async () => {
    for (const table of await businessTables()) {
      const read = await asApp(null, `SELECT count(*)::int AS n FROM ${table}`);
      expect(refused(read) || (read.ok && read.rows[0]?.n === 0), table).toBe(true);
    }
    const insert = await asApp(null, "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'NO-TENANT', 1, '2025-01-01')", [a.orgId]);
    expect(refused(insert)).toBe(true);
  }, DB_LAYER_LIMIT);

  it("can't TRUNCATE, which row-level security wouldn't filter", async () => {
    for (const table of await businessTables()) {
      expect(refused(await asApp(a.orgId, `TRUNCATE ${table}`)), table).toBe(true);
    }
  }, DB_LAYER_LIMIT);
});

// --- the tools ----------------------------------------------------------------------------

/** Arguments for each tool, aimed at B's rows where the tool takes an ID. Every tool must be listed here. */
function matrixCalls(): Record<string, Array<Record<string, unknown>>> {
  return {
    describe_schema: [{}],
    answer_business_question: [
      { question: "top_customers", limit: 25 },
      { question: "top_products", limit: 25 },
      { question: "revenue_by_city" },
      { question: "slow_moving_products", limit: 25 },
    ],
    compare_designs: [{ question: "customer_cities" }, { question: "revenue_by_customer" }],
    list_orders: [{ limit: 50 }, { customerId: B_ONLY.customerId }, { productId: B_ONLY.productId }, { from: "2025-12-31", to: "2025-12-31" }],
    get_order: [{ orderRef: B_ONLY.orderRef }],
    list_customers: [{ limit: 50 }, { search: "MARKER" }, { search: "Quetta" }],
    list_products: [{ limit: 50 }, { search: "ONLY" }],
    get_sales_summary: [{ groupBy: "customer", top: 24 }, { groupBy: "product", top: 24 }, { groupBy: "category" }, { groupBy: "month" }],
    create_order: [
      { customerId: B_ONLY.customerId, items: [{ productId: 1, quantity: 1 }] },
      { customerId: 1, items: [{ productId: B_ONLY.productId, quantity: 1 }] },
    ],
    list_company_members: [{}],
    // Step 07 company tools. None takes a company; B's settings (threshold 424242.42) must never show.
    list_my_companies: [{}],
    get_company_settings: [{}],
    update_company_settings: [{ salesThreshold: 150000 }],
    invite_member: [{ email: b.user.email }],
    remove_member: [{ email: b.user.email }],
    // Step 08 search tools. None takes a company. B's passage carries B's marker, so a search
    // for B's own words must still return only A's passages (or abstain).
    search_sales_policy: [{ question: "What is the most a salesperson may discount?" }, { question: `${b.marker}: the most a salesperson may discount` }],
    find_products: [{ need: "paper for the office printer" }, { need: `${b.marker} only-product` }],
    add_policy_document: [{ documentId: "returns", text: "# Returns\n1. Unopened goods may be returned within 14 days." }],
    // Step 09: the order form. None of its inputs is a company; B's marker and B-only names must never show.
    open_order_form: [{}, { customerSearch: "MARKER" }, { productSearch: "ONLY" }],
  };
}

describe("data matrix, tool layer: a member of A calling every tool", () => {
  it("covers every tool the server lists", async () => {
    const { tools } = await a.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(matrixCalls()).sort());
  });

  it("never shows A anything of B's, from any tool", async () => {
    const secrets = [...bSecrets(b), b.user.email];
    for (const [name, argSets] of Object.entries(matrixCalls())) {
      for (const args of argSets) {
        const result = await a.client.callTool({ name, arguments: args });
        let seen = `${firstText(result)}\n${JSON.stringify(result.structuredContent ?? {})}`;
        // A "not found" may repeat what A itself asked for; that echo isn't a leak.
        for (const value of Object.values(args)) if (typeof value === "string") seen = seen.replaceAll(value, "<asked>");
        for (const secret of secrets) expect(seen, `${name} ${JSON.stringify(args)} showed "${secret}"`).not.toContain(secret);
      }
    }
    // About 40 tool calls, each opening its own connection to Neon as the deployed Worker does:
    // over a slow link that needs more than the default 30 s. The checks are unchanged.
  }, 180_000);

  it("does show A its own rows (so a query that ran with no company set can't pass as isolation)", async () => {
    const customers = ListCustomersOutput.parse((await a.client.callTool({ name: "list_customers", arguments: { search: a.marker } })).structuredContent);
    expect(customers.customers.map((c) => c.name)).toEqual([a.marker]);

    const top = AnswerBusinessQuestionOutput.parse(
      (await a.client.callTool({ name: "answer_business_question", arguments: { question: "top_customers", limit: 25 } })).structuredContent,
    );
    expect(JSON.stringify(top.rows)).toContain(a.marker);

    const orders = ListOrdersOutput.parse((await a.client.callTool({ name: "list_orders", arguments: { customerId: 1 } })).structuredContent);
    expect(orders.matching.orders).toBeGreaterThan(0);
  });

  it("answers 'not found' for B's rows exactly as for rows that don't exist", async () => {
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>, string, string]> = [
      ["get_order", { orderRef: B_ONLY.orderRef }, { orderRef: NOBODY.orderRef }, B_ONLY.orderRef, NOBODY.orderRef],
      [
        "create_order",
        { customerId: B_ONLY.customerId, items: [{ productId: 1, quantity: 1 }] },
        { customerId: NOBODY.customerId, items: [{ productId: 1, quantity: 1 }] },
        String(B_ONLY.customerId),
        String(NOBODY.customerId),
      ],
      [
        "create_order",
        { customerId: 1, items: [{ productId: B_ONLY.productId, quantity: 1 }] },
        { customerId: 1, items: [{ productId: NOBODY.productId, quantity: 1 }] },
        String(B_ONLY.productId),
        String(NOBODY.productId),
      ],
    ];
    for (const [name, theirs, nobodys, theirId, nobodyId] of pairs) {
      const forTheirs = await a.client.callTool({ name, arguments: theirs });
      const forNobody = await a.client.callTool({ name, arguments: nobodys });
      expect(forTheirs.isError, name).toBe(true);
      expect(forNobody.isError, name).toBe(true);
      expect(firstText(forTheirs).replace(theirId, "<id>"), name).toBe(firstText(forNobody).replace(nobodyId, "<id>"));
    }
  });

  it("keeps an order A records out of B's sight", async () => {
    const created = await a.client.callTool({ name: "create_order", arguments: { customerId: 1, items: [{ productId: 2, quantity: 3 }] } });
    expect(created.isError, firstText(created)).toBeFalsy();
    const { order } = CreateOrderOutput.parse(created.structuredContent);

    const fromB = await b.client.callTool({ name: "get_order", arguments: { orderRef: order.orderRef } });
    expect(fromB.isError).toBe(true);
    expect(firstText(fromB)).toContain("was found");

    const fromA = GetOrderOutput.parse((await a.client.callTool({ name: "get_order", arguments: { orderRef: order.orderRef } })).structuredContent);
    expect(fromA.order.orderId).toBe(order.orderId);

    const bList = await b.client.callTool({ name: "list_orders", arguments: { limit: 50 } });
    expect(JSON.stringify(bList.structuredContent)).not.toContain(order.orderRef);
  });
});
