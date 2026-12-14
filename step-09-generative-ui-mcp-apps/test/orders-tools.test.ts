// The step 06 tools through MCP, as Claude and ChatGPT call them: paging,
// filters, summaries that add up, and a write that is validated, copies the
// price, and saves everything or nothing.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import {
  CreateOrderInput,
  CreateOrderOutput,
  GetOrderOutput,
  GetSalesSummaryOutput,
  ListCustomersOutput,
  ListOrdersOutput,
  ListProductsOutput,
} from "../src/sales/order-schemas";
import { createOrder } from "../src/sales/orders";
import { AnswerBusinessQuestionOutput } from "../src/sales/schemas";
import { newSeededUser, withOwnerDb } from "./db";
import { addToCompany, connectAs, firstText, getAccessToken, signUp, type TestUser } from "./helpers";

type McpClient = Awaited<ReturnType<typeof newSeededUser>>["client"];
let user: TestUser;
let client: McpClient;

beforeAll(async () => {
  ({ user, client } = await newSeededUser("orders"));
});
afterAll(async () => {
  await client.close();
});

async function call(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}
async function ok<T>(name: string, args: Record<string, unknown>, schema: { parse(v: unknown): T }): Promise<T> {
  const result = await call(name, args);
  expect(result.isError, firstText(result)).toBeFalsy();
  return schema.parse(result.structuredContent);
}
async function ownerCount(sql: string, values: unknown[]): Promise<number> {
  const { rows } = await withOwnerDb((db) => db.query<{ n: number }>(sql, values));
  return rows[0]!.n;
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first, with a correct total", async () => {
    const refs: string[] = [];
    const dates: string[] = [];
    let cursor: string | null = null;
    let matching = 0;
    do {
      const page: ListOrdersOutput = await ok("list_orders", { limit: 50, ...(cursor && { cursor }) }, ListOrdersOutput);
      expect(page.orders.length).toBeLessThanOrEqual(50);
      refs.push(...page.orders.map((o) => o.orderRef));
      dates.push(...page.orders.map((o) => o.orderDate));
      matching = page.matching.orders;
      cursor = page.nextCursor;
    } while (cursor);

    const total = await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.personalOrgId]);
    expect(refs.length).toBe(total);
    expect(new Set(refs).size).toBe(total);
    expect(matching).toBe(total);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("keeps each page small: 20 by default", async () => {
    const page = await ok("list_orders", {}, ListOrdersOutput);
    expect(page.orders.length).toBe(20);
    expect(page.nextCursor).not.toBeNull();
  });

  it("filters by date range, customer and product", async () => {
    const byDate = await ok("list_orders", { from: "2025-03-01", to: "2025-03-31", limit: 50 }, ListOrdersOutput);
    expect(byDate.orders.length).toBeGreaterThan(0);
    expect(byDate.orders.every((o) => o.orderDate >= "2025-03-01" && o.orderDate <= "2025-03-31")).toBe(true);
    expect(byDate.matching.orders).toBe(
      await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN '2025-03-01' AND '2025-03-31'", [user.personalOrgId]),
    );

    const byCustomer = await ok("list_orders", { customerId: 1, limit: 50 }, ListOrdersOutput);
    expect(byCustomer.orders.every((o) => o.customer.customerId === 1)).toBe(true);

    const byProduct = await ok("list_orders", { productId: 2, limit: 50 }, ListOrdersOutput);
    expect(byProduct.matching.orders).toBe(
      await ownerCount("SELECT count(DISTINCT order_id)::int AS n FROM order_items WHERE org_id = $1 AND product_id = 2", [user.personalOrgId]),
    );
  });

  it("refuses a tampered cursor, a cursor reused with other filters, and another tool's cursor, with a way forward", async () => {
    const first = await ok("list_orders", { limit: 5 }, ListOrdersOutput);
    const tampered = await call("list_orders", { limit: 5, cursor: `${first.nextCursor}x` });
    expect(tampered.isError).toBe(true);
    expect(firstText(tampered)).toMatch(/without cursor/);

    const otherFilters = await call("list_orders", { limit: 5, customerId: 1, cursor: first.nextCursor });
    expect(otherFilters.isError).toBe(true);
    expect(firstText(otherFilters)).toMatch(/different filters/);

    const products = await ok("list_products", { limit: 2 }, ListProductsOutput);
    const wrongTool = await call("list_orders", { limit: 5, cursor: products.nextCursor });
    expect(wrongTool.isError).toBe(true);
  });

  it("refuses a limit outside 1 to 50, dates the wrong way round, and unknown arguments such as a company", async () => {
    for (const args of [{ limit: 0 }, { limit: 51 }, { from: "2025-05-01", to: "2025-04-01" }, { orgId: "someone-else" }]) {
      const result = await call("list_orders", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("get_order, list_customers and list_products", () => {
  it("shows one order with its lines adding up to its total", async () => {
    const { order } = await ok("get_order", { orderRef: "SO-2025-0005" }, GetOrderOutput);
    expect(order.items.length).toBeGreaterThan(1); // a spreadsheet row that held a list
    expect(order.total).toBeCloseTo(order.items.reduce((n, i) => n + i.quantity * i.unitPrice, 0), 2);
    expect(order.recordedAt).toBeNull(); // imported history
  });

  it("pages through every customer and product", async () => {
    let cursor: string | null = null;
    const ids: number[] = [];
    do {
      const page: ListCustomersOutput = await ok("list_customers", { limit: 7, ...(cursor && { cursor }) }, ListCustomersOutput);
      ids.push(...page.customers.map((c) => c.customerId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids.length).toBe(await ownerCount("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [user.personalOrgId]));
    expect(new Set(ids).size).toBe(ids.length);

    const products = await ok("list_products", { limit: 50 }, ListProductsOutput);
    expect(products.products.length).toBe(await ownerCount("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [user.personalOrgId]));
  });

  it("searches literally: a % matches a percent sign, not everything", async () => {
    const all = await ok("list_customers", { search: "%" }, ListCustomersOutput);
    expect(all.customers).toEqual([]);
    const some = await ok("list_products", { search: "paper" }, ListProductsOutput);
    expect(some.products.every((p) => /paper/i.test(`${p.name} ${p.sku} ${p.category}`))).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("adds up to the same revenue as answer_business_question, by month", async () => {
    const summary = await ok("get_sales_summary", { groupBy: "month", top: 24 }, GetSalesSummaryOutput);
    const monthly = await ok("answer_business_question", { question: "monthly_revenue" }, AnswerBusinessQuestionOutput);
    const fromQuestion = monthly.rows.reduce((n, r) => n + Number(r.revenue), 0);
    expect(summary.totals.revenue).toBeCloseTo(fromQuestion, 2);
    expect(summary.groups.map((g) => g.key)).toEqual(monthly.rows.map((r) => r.month));
    expect(summary.others).toBeNull();
  });

  it("ranks customers like top_customers, and folds the rest into others", async () => {
    const summary = await ok("get_sales_summary", { groupBy: "customer", top: 3 }, GetSalesSummaryOutput);
    const top = await ok("answer_business_question", { question: "top_customers", limit: 3 }, AnswerBusinessQuestionOutput);
    expect(summary.groups.map((g) => g.label)).toEqual(top.rows.map((r) => r.customer));
    expect(summary.others).not.toBeNull();
    const shown = summary.groups.reduce((n, g) => n + g.revenue, 0) + summary.others!.revenue;
    expect(shown).toBeCloseTo(summary.totals.revenue, 2);
  });

  it("narrows to a period and says so", async () => {
    const summary = await ok("get_sales_summary", { groupBy: "category", from: "2025-01-01", to: "2025-01-31" }, GetSalesSummaryOutput);
    expect(summary.period).toEqual({ from: "2025-01-01", to: "2025-01-31" });
    expect(summary.totals.orders).toBeGreaterThan(0);
  });
});

describe("create_order", () => {
  it("records an order with today's list prices copied onto its lines", async () => {
    const products = await ok("list_products", { limit: 50 }, ListProductsOutput);
    const [p1, p2] = products.products;
    const { order, created } = await ok(
      "create_order",
      { customerId: 2, items: [{ productId: p1!.productId, quantity: 4 }, { productId: p2!.productId, quantity: 1 }] },
      CreateOrderOutput,
    );
    expect(created).toBe(true);
    expect(order.orderRef).toMatch(/^SO-\d{4}-\d{4,}$/);
    expect(order.recordedAt).not.toBeNull();
    const line1 = order.items.find((i) => i.productId === p1!.productId)!;
    expect(line1.unitPrice).toBe(p1!.listPrice);
    expect(order.total).toBeCloseTo(4 * p1!.listPrice + p2!.listPrice, 2);

    const { rows } = await withOwnerDb((db) =>
      db.query("SELECT created_by FROM orders WHERE org_id = $1 AND order_id = $2", [user.personalOrgId, order.orderId]),
    );
    expect(rows[0]).toEqual({ created_by: user.id });

    // A later price change doesn't rewrite the sale (the copy kept on purpose in step 5).
    await withOwnerDb((db) => db.query("UPDATE products SET list_price = list_price + 100 WHERE org_id = $1 AND product_id = $2", [user.personalOrgId, p1!.productId]));
    const again = await ok("get_order", { orderRef: order.orderRef }, GetOrderOutput);
    expect(again.order.items.find((i) => i.productId === p1!.productId)!.unitPrice).toBe(p1!.listPrice);
  });

  it("returns the same order, not a duplicate, when retried with the same idempotencyKey", async () => {
    const args = { customerId: 3, items: [{ productId: 3, quantity: 2 }], idempotencyKey: `retry-${crypto.randomUUID()}` };
    const first = await ok("create_order", args, CreateOrderOutput);
    const second = await ok("create_order", args, CreateOrderOutput);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.order.orderId).toBe(first.order.orderId);
  });

  it("refuses bad input with a message the model can act on, and saves nothing", async () => {
    const before = await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.personalOrgId]);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ customerId: 1, items: [] }, /at least one item/],
      [{ customerId: 1, items: [{ productId: 1, quantity: 1 }, { productId: 1, quantity: 2 }] }, /only once/],
      [{ customerId: 1, items: [{ productId: 1, quantity: 0 }] }, /at least 1/],
      [{ customerId: 1, items: [{ productId: 1, quantity: 1.5 }] }, /whole number/],
      [{ customerId: 1, items: [{ productId: 1, quantity: 1 }], orderDate: "2999-01-01" }, /today/],
      [{ customerId: 1, items: [{ productId: 1, quantity: 1, unitPrice: 1 }] }, /unitPrice|Unrecognized/i],
      [{ customerId: 1, items: [{ productId: 1, quantity: 1 }], orgId: "another-company" }, /orgId|Unrecognized/i],
      [{ customerId: 424242, items: [{ productId: 1, quantity: 1 }] }, /No customer 424242 was found/],
      [{ customerId: 1, items: [{ productId: 424242, quantity: 1 }, { productId: 424243, quantity: 1 }] }, /No products 424242, 424243 were found/],
    ];
    for (const [args, message] of cases) {
      const result = await call("create_order", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(firstText(result), JSON.stringify(args)).toMatch(message);
    }
    expect(await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.personalOrgId])).toBe(before);
  });

  it("saves the header and the lines together or not at all", async () => {
    // Make the lines' insert fail AFTER the header has been inserted, inside the real forTenant transaction.
    const ctx = { hyperdrive: env.HYPERDRIVE, orgId: user.personalOrgId };
    const input = CreateOrderInput.parse({ customerId: 1, items: [{ productId: 1, quantity: 1 }], idempotencyKey: `atomic-${crypto.randomUUID()}` });
    await expect(
      forTenant(
        ctx,
        (db) =>
          createOrder(
            {
              orgId: db.orgId,
              query: (text, values) => (text.includes("INSERT INTO order_items") ? Promise.reject(new Error("planned line failure")) : db.query(text, values)),
            },
            user.id,
            input,
          ),
        { mode: "write" },
      ),
    ).rejects.toThrow("planned line failure");
    expect(
      await ownerCount("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND idempotency_key = $2", [user.personalOrgId, input.idempotencyKey]),
    ).toBe(0);
  });
});

describe("who may record orders", () => {
  it("a member (not only an admin) may record an order", async () => {
    const member = await signUp("sales-rep");
    await addToCompany(member.id, user.personalOrgId, "member");
    const memberClient = await connectAs(await getAccessToken(member, user.personalOrgId));
    const result = await memberClient.callTool({ name: "create_order", arguments: { customerId: 1, items: [{ productId: 2, quantity: 1 }] } });
    expect(result.isError, firstText(result)).toBeFalsy();
    await memberClient.close();
  });

  it("an app granted only sales:read can't record orders: the server asks for sales:write", async () => {
    const readOnly = await connectAs(await getAccessToken(user, user.personalOrgId, "openid sales:read"));
    const listed = await readOnly.callTool({ name: "list_orders", arguments: { limit: 1 } });
    expect(listed.isError).toBeFalsy();
    await expect(readOnly.callTool({ name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] } })).rejects.toThrow(
      /403|insufficient_scope|sales:write/i,
    );
    await readOnly.close();
  });
});
