// The step 5 sales tools, called through MCP as Claude and ChatGPT call them,
// with answers checked against totals worked out another way (practice question 10).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AnswerBusinessQuestionOutput,
  BUSINESS_QUESTIONS,
  DescribeSchemaOutput,
  type BusinessQuestion,
} from "../src/sales/schemas";
import { newSeededUser, withOwnerDb } from "./db";
import { firstText, newConnectedUser, type TestUser } from "./helpers";

type McpClient = Awaited<ReturnType<typeof newSeededUser>>["client"];
let user: TestUser;
let client: McpClient;

beforeAll(async () => {
  ({ user, client } = await newSeededUser("sales"));
});
afterAll(async () => {
  await client.close();
});

async function ask(args: Record<string, unknown>): Promise<AnswerBusinessQuestionOutput> {
  const result = await client.callTool({ name: "answer_business_question", arguments: args });
  expect(result.isError, firstText(result)).toBeFalsy();
  return AnswerBusinessQuestionOutput.parse(result.structuredContent);
}

describe("tools/list", () => {
  it("lists the sales, member, company and search tools, each with the annotations its effect deserves", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "add_policy_document",
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_settings",
      "get_order",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_customers",
      "list_my_companies",
      "list_orders",
      "list_products",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "update_company_settings",
    ]);
    // The tools that change something, and how. Every other tool only reads.
    const writers: Record<string, { destructiveHint: boolean; idempotentHint: boolean }> = {
      create_order: { destructiveHint: false, idempotentHint: false }, // adds an order; a repeat adds another
      invite_member: { destructiveHint: false, idempotentHint: true }, // a repeat returns the same invitation
      update_company_settings: { destructiveHint: true, idempotentHint: true }, // overwrites the old values
      remove_member: { destructiveHint: true, idempotentHint: true }, // takes someone's access away
      add_policy_document: { destructiveHint: true, idempotentHint: false }, // replaces the old version; a repeat bumps the version again
    };
    for (const tool of tools) {
      const writes = writers[tool.name];
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: !writes,
        destructiveHint: writes?.destructiveHint ?? false,
        idempotentHint: writes?.idempotentHint ?? true,
        openWorldHint: false,
      });
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("offers no input that could name a company or carry SQL", async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const props = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
      expect(props.filter((p) => /org|company|tenant|user|sql|query/i.test(p)), tool.name).toEqual([]);
    }
  });
});

describe("describe_schema", () => {
  it("describes every table with keys that include the company, and links read from the foreign keys", async () => {
    const result = await client.callTool({ name: "describe_schema", arguments: {} });
    expect(result.isError, firstText(result)).toBeFalsy();
    const { tables, relationships } = DescribeSchemaOutput.parse(result.structuredContent);

    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items", "flat_sales"]);
    for (const table of tables) {
      expect(table.primaryKey, table.name).toContain("org_id");
      for (const fk of table.foreignKeys) expect(fk.columns, `${table.name} foreign key`).toContain("org_id");
    }
    const items = tables.find((t) => t.name === "order_items")!;
    expect(items.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(items.foreignKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ referencesTable: "orders", onDelete: "cascade" }),
        expect.objectContaining({ referencesTable: "products", onDelete: "restrict" }),
      ]),
    );
    expect(items.checks.join(" ")).toContain("quantity > 0");
    expect(items.columns.find((c) => c.name === "unit_price")?.description).toMatch(/on purpose/);
    expect(relationships).toEqual(expect.arrayContaining([{ from: "customers", to: "orders", kind: "one-to-many", via: ["org_id", "customer_id"] }]));

    // Row counts are the caller's company's own.
    const orders = await withOwnerDb((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.personalOrgId]));
    expect(tables.find((t) => t.name === "orders")!.rowCount).toBe(orders.rows[0]!.n);
    expect(JSON.stringify(result.structuredContent)).not.toContain("Ayesha"); // no sample rows
  });

  it("describes one table when asked", async () => {
    const result = await client.callTool({ name: "describe_schema", arguments: { table: "flat_sales" } });
    const { tables } = DescribeSchemaOutput.parse(result.structuredContent);
    expect(tables.map((t) => t.name)).toEqual(["flat_sales"]);
  });
});

describe("answer_business_question", () => {
  it("answers all ten questions with output that matches the schema", async () => {
    for (const question of Object.keys(BUSINESS_QUESTIONS) as BusinessQuestion[]) {
      const answer = await ask({ question });
      expect(answer.question).toBe(question);
      expect(answer.rows.length, question).toBeGreaterThan(0);
      expect(answer.summary.length, question).toBeGreaterThan(10);
      for (const row of answer.rows) expect(Object.keys(row).sort(), question).toEqual(answer.columns.map((c) => c.name).sort());
    }
    // Ten tool calls in a row, each opening its own Neon connection (about 3 s each
    // on the free tier), outrun the 30 s default; the checks themselves are unchanged.
  }, 120_000);

  it("gets monthly revenue that adds up to the spreadsheet's total, worked out separately from the raw cells", async () => {
    const answer = await ask({ question: "monthly_revenue" });
    const total = answer.rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    // An independent total: straight from the spreadsheet's text cells, splitting the lists.
    const { rows } = await withOwnerDb((db) =>
      db.query<{ total: string }>(
        `SELECT sum(trim(q)::int * trim(p)::numeric) AS total
         FROM staging.flat_sales, unnest(string_to_array(quantity, ';'), string_to_array(unit_price, ';')) AS x(q, p)
         WHERE org_id = $1`,
        [user.personalOrgId],
      ),
    );
    expect(total).toBeCloseTo(Number(rows[0]!.total), 2);
    expect(answer.period).toEqual({ from: expect.stringMatching(/^2025-01/), to: expect.stringMatching(/^2025-12/) });
    expect(answer.rows).toHaveLength(12);
  });

  it("ranks the best customer the same way a direct query does", async () => {
    const answer = await ask({ question: "top_customers", limit: 1 });
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string; revenue: string }>(
        `SELECT c.name, sum(i.quantity * i.unit_price) AS revenue
         FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
         WHERE c.org_id = $1 GROUP BY c.customer_id, c.name ORDER BY revenue DESC, c.name LIMIT 1`,
        [user.personalOrgId],
      ),
    );
    expect(answer.rows[0]).toMatchObject({ customer: rows[0]!.name, revenue: Number(rows[0]!.revenue) });
    expect(answer.truncated).toBe(true);
  });

  it("narrows to a period", async () => {
    const answer = await ask({ question: "monthly_revenue", from: "2025-03-01", to: "2025-03-31" });
    expect(answer.rows.map((r) => r.month)).toEqual(["2025-03"]);
    expect(answer.period).toEqual({ from: "2025-03-01", to: "2025-03-31" });
  });

  it("shows the copy kept on purpose: sales at the old price after a price change", async () => {
    const answer = await ask({ question: "sold_vs_list_price" });
    expect(answer.rows.map((r) => r.product)).toEqual(expect.arrayContaining(["A4 Copy Paper (500 sheets)", "Stretch Film 18in"]));
    const paper = answer.rows.find((r) => r.product === "A4 Copy Paper (500 sheets)")!;
    expect(paper).toMatchObject({ list_price: 1600, lowest_sold_price: 1450 });
  });

  it("puts the product sold only once at the top of the slow movers", async () => {
    const answer = await ask({ question: "slow_moving_products", limit: 1 });
    expect(answer.rows[0]).toMatchObject({ product: "Label Printer", units: 1 });
  });

  it("refuses a period that ends before it starts, with a clear error", async () => {
    const result = await client.callTool({
      name: "answer_business_question",
      arguments: { question: "monthly_revenue", from: "2025-06-01", to: "2025-01-01" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("from must be on or before to");
  });

  it("refuses a question that isn't on the list, and any extra argument such as a company ID", async () => {
    const unknown = await client.callTool({ name: "answer_business_question", arguments: { question: "DROP TABLE orders" } });
    expect(unknown.isError).toBe(true);
    const extra = await client.callTool({
      name: "answer_business_question",
      arguments: { question: "top_customers", org_id: "demo" },
    });
    expect(extra.isError).toBe(true);
  });

  it("tells a company with no sales data how to load some, instead of failing", async () => {
    const empty = await newConnectedUser("empty");
    const result = await empty.client.callTool({ name: "answer_business_question", arguments: { question: "top_products" } });
    expect(result.isError).toBeFalsy();
    const answer = AnswerBusinessQuestionOutput.parse(result.structuredContent);
    expect(answer).toMatchObject({ period: null, rows: [], rowCount: 0 });
    expect(answer.summary).toContain("no sales data yet");
    await empty.client.close();
  });
});
