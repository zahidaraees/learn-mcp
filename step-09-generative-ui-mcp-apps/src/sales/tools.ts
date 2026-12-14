// The sales tools.
//
// Read tools (sales:read): describe_schema, answer_business_question,
// compare_designs (from step 5), and list_orders, get_order, list_customers,
// list_products and get_sales_summary (step 6).
// Write tool (sales:write + the "sales: create" permission): create_order.
//
// Step 09: three tools open a widget (an MCP Apps ui:// resource, src/ui/resources.ts)
// beside their answer, and the model picks the screen by picking the tool:
// list_orders -> the orders table, get_sales_summary -> the sales chart,
// open_order_form -> the order form (which records the sale through create_order).
// Each still returns its text summary and structuredContent, so clients without
// widgets get the same answer. registerAppTool is the standard ext-apps helper: it
// is registerTool plus the _meta that names the widget.
//
// Every handler:
// 1. checks the scope and role first (guard.ts), on every call;
// 2. reaches the database ONLY through the tenant router (tenant/router.ts),
//    which picks the company's database (shared or dedicated) and runs the work
//    through forTenant (db/tenant.ts), which sets the company from the verified
//    identity for one transaction; no tool argument ever supplies a company or
//    user, and no tool knows which tier its company is on;
// 3. runs fixed, reviewed SQL with values as parameters;
// 4. returns a short text answer plus structuredContent that matches its outputSchema;
// 5. turns a problem the caller can fix into a clear, recoverable message, and
//    anything else into a generic message with an error ID. Row values and
//    database error details never go into the reply or the logs (lesson 19.10).
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { toolAccessError } from "../auth/guard";
import type { Identity } from "../auth/identity";
import { DatabaseNotConfiguredError, type TenantDb } from "../db/tenant";
import { TenantRouteError, type TenantData } from "../tenant/router";
import { listCustomers, listProducts } from "./catalog";
import { compareDesigns } from "./compare";
import { describeSchema } from "./describe";
import { ToolInputError } from "./errors";
import {
  CreateOrderInput,
  CreateOrderOutput,
  GetOrderInput,
  GetOrderOutput,
  GetSalesSummaryInput,
  GetSalesSummaryOutput,
  ListCustomersInput,
  ListCustomersOutput,
  ListOrdersInput,
  ListOrdersOutput,
  ListProductsInput,
  ListProductsOutput,
  todayUtc,
  type OrderDetail,
} from "./order-schemas";
import { createOrder, getOrder, listOrders } from "./orders";
import { answerQuestion } from "./questions";
import {
  AnswerBusinessQuestionInput,
  AnswerBusinessQuestionOutput,
  CompareDesignsInput,
  CompareDesignsOutput,
  DescribeSchemaInput,
  DescribeSchemaOutput,
} from "./schemas";
import { salesSummary } from "./summary";
import { WIDGETS } from "../ui/resources";
import { OpenOrderFormInput, OpenOrderFormOutput } from "../ui/schemas";

/** The _meta that tells the host which widget to show with a tool's result. */
const opensWidget = (uri: string) => ({ ui: { resourceUri: uri } });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// create_order adds a row and deletes or overwrites nothing, so it isn't
// destructive. A second identical call records a second order unless it sends
// the same idempotencyKey, so it isn't idempotent.
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const money = (n: number): string =>
  `PKR ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** A Postgres error's code and constraint, which carry no row values, for the log. */
function safeErrorFields(error: unknown): Record<string, string> {
  if (error instanceof ToolInputError) return { kind: "input" };
  const e = error as { code?: unknown; constraint?: unknown; name?: unknown };
  return {
    kind: typeof e?.code === "string" ? "database" : "internal",
    ...(typeof e?.code === "string" && { code: e.code }),
    ...(typeof e?.constraint === "string" && { constraint: e.constraint }),
    ...(typeof e?.name === "string" && { name: e.name }),
  };
}

export function registerSalesTools(server: McpServer, data: TenantData, identity: Identity): void {
  /** Runs one tool's work with the access check, the tenant router and error handling around it. */
  async function run<T extends Record<string, unknown>>(
    toolName: string,
    mode: "read" | "write",
    work: (db: TenantDb) => Promise<T>,
    describe: (data: T) => string,
  ): Promise<CallToolResult> {
    const denied = toolAccessError(identity, toolName);
    if (denied) return denied;
    try {
      const result = await data.run(work, { mode });
      return { content: [{ type: "text", text: describe(result) }], structuredContent: result };
    } catch (error) {
      if (error instanceof ToolInputError) {
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
      if (error instanceof TenantRouteError) {
        return {
          isError: true,
          content: [{ type: "text", text: `This company's sales database can't be reached right now (${error.message}). Tell the user to ask the server's owner to check its configuration.` }],
        };
      }
      if (error instanceof DatabaseNotConfiguredError) {
        return {
          isError: true,
          content: [{ type: "text", text: "The sales database isn't connected on this server yet. Tell the user to ask the server's owner to set up Hyperdrive." }],
        };
      }
      const e = error as { code?: unknown; constraint?: unknown };
      if (toolName === "create_order" && e?.code === "23505") {
        // Two calls with the same idempotencyKey or order number at once: one won.
        return {
          isError: true,
          content: [{ type: "text", text: "Another order was recorded at the same moment, so this one wasn't saved. Call create_order again with the same input." }],
        };
      }
      const errorId = randomUUID();
      // Who and which tool, for tracing; never the rows or the database's message text.
      console.error(JSON.stringify({ tool: toolName, errorId, orgId: identity.orgId, userId: identity.userId, ...safeErrorFields(error) }));
      return {
        isError: true,
        content: [{ type: "text", text: `The sales database couldn't answer just now. Try again in a moment. (Error ID ${errorId})` }],
      };
    }
  }

  // --- step 5 tools, now through the tenant router --------------------------------------------------

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the user's sales database: its tables (customers, categories, products, orders, order_items, and " +
        "flat_sales, the old spreadsheet), their columns, primary and foreign keys, unique and CHECK rules, how the " +
        "tables link, and how many rows the user's company has in each. Use it before explaining the database design or " +
        "normal forms, or when you need to know what data exists. It returns no sample rows; to answer a business " +
        "question use answer_business_question or get_sales_summary, and to see orders use list_orders.",
      inputSchema: DescribeSchemaInput,
      outputSchema: DescribeSchemaOutput,
      annotations: READ_ONLY,
    },
    ({ table }) =>
      run(
        "describe_schema",
        "read",
        (db) => describeSchema(db, db.orgId, table),
        (data) =>
          "The sales database, for your company:\n" +
          data.tables
            .map((t) => {
              const fks = t.foreignKeys.map((fk) => `${fk.columns.join(", ")} -> ${fk.referencesTable}`).join("; ");
              return (
                `- ${t.name} (${t.rowCount} rows): ${t.purpose ?? ""}\n` +
                `  key (${t.primaryKey.join(", ")}); columns ${t.columns.map((c) => c.name).join(", ")}` +
                (fks ? `\n  links: ${fks}` : "")
              );
            })
            .join("\n"),
      ),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the user's own sales by running one of ten fixed, reviewed queries: monthly revenue, " +
        "top products, top (best) customers, revenue by category, revenue by city, average order value, new customers " +
        "by month, repeat customer rate, slow-moving products, or sales made at a price other than today's list price. " +
        "Pick the closest question; you can't send SQL. Optionally narrow it to a period with from and to " +
        "(YYYY-MM-DD); without them it covers all of the company's sales. Amounts are in Pakistani rupees (PKR). " +
        "Use it for questions such as 'who bought the most last month?' or 'what sells best?'. For plain totals by " +
        "month, product, customer or category, get_sales_summary is shorter.",
      inputSchema: AnswerBusinessQuestionInput,
      outputSchema: AnswerBusinessQuestionOutput,
      annotations: READ_ONLY,
    },
    (input) =>
      run(
        "answer_business_question",
        "read",
        (db) => answerQuestion(db, db.orgId, input),
        (data) => {
          const preview = data.rows
            .slice(0, 10)
            .map((row) => `- ${data.columns.map((c) => `${c.label}: ${row[c.name] ?? "-"}`).join(", ")}`)
            .join("\n");
          const more = data.truncated ? "\nThere are more rows; raise limit to see them." : "";
          return `${data.summary}${preview ? `\n${preview}` : ""}${more}`;
        },
      ),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized design",
      description:
        "Run the same question on the old flat sales spreadsheet and on the normalized tables, and show where they " +
        "disagree and which anomaly (update, insert, delete, or several values in one cell) causes it, using the " +
        "user's own data. Use it when the user asks why the old spreadsheet gave wrong or contradictory answers (for " +
        "example a customer with two cities, a product with two prices, a misspelled category, totals that don't add " +
        "up) or what normalization fixed.",
      inputSchema: CompareDesignsInput,
      outputSchema: CompareDesignsOutput,
      annotations: READ_ONLY,
    },
    ({ question }) =>
      run(
        "compare_designs",
        "read",
        (db) => compareDesigns(db, db.orgId, question),
        (data) => {
          const diffs = data.differences
            .slice(0, 8)
            .map((d) => `- ${d.key}: spreadsheet says ${d.flatValue}; normalized says ${d.normalizedValue}.`)
            .join("\n");
          const anomalies = data.anomalies.map((a) => `- ${a.kind} anomaly: ${a.description} Example: ${a.example}`).join("\n");
          return (
            `${data.differences.length} difference(s) between the spreadsheet and the normalized tables.\n` +
            (diffs ? `${diffs}\n` : "") +
            `Why:\n${anomalies}\n${data.explanation}`
          );
        },
      ),
  );

  // --- step 6: paged reads ----------------------------------------------------------------

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show the user's company's sales orders as an interactive table (in clients that show widgets), newest first, " +
        "with a Show more button for the next page. Use it when the user wants to see, browse or check individual " +
        "orders. Filter by date range (from, to as YYYY-MM-DD), " +
        "by customer (customerId) or by a product on the order (productId); find those IDs with list_customers and " +
        "list_products. Returns at most limit orders (default 20, up to 50) with each order's number, date, customer, " +
        "item count and total, plus how many orders match in all. If nextCursor isn't null there are more: pass it " +
        "back as cursor with the same filters for the next page. Don't page through everything to add up totals; use " +
        "get_sales_summary for that. Use get_order to see one order's lines. Amounts are in PKR.",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: READ_ONLY,
      _meta: opensWidget(WIDGETS.ordersTable.uri),
    },
    (input) =>
      run(
        "list_orders",
        "read",
        (db) => listOrders(db, input),
        (data) => {
          if (data.matching.orders === 0) return "No orders match these filters.";
          const lines = data.orders
            .map((o) => `- ${o.orderRef} on ${o.orderDate}: ${o.customer.name} (${o.customer.city}), ${o.itemCount} item(s), ${money(o.total)}`)
            .join("\n");
          const more = data.nextCursor ? "\nMore orders follow: call again with cursor set to nextCursor." : "";
          return (
            `${data.matching.orders} order(s) match, worth ${money(data.matching.revenue)} in all. ` +
            `Showing ${data.orders.length}:\n${lines}${more}`
          );
        },
      ),
  );

  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description:
        "Show one of the user's company's orders by its order number (such as SO-2025-0042): the customer, each " +
        "product with its quantity and the price charged on the day of sale, and the total in PKR. If it says the " +
        "order was not found, check the number with list_orders; don't guess other numbers.",
      inputSchema: GetOrderInput,
      outputSchema: GetOrderOutput,
      annotations: READ_ONLY,
    },
    ({ orderRef }) => run("get_order", "read", (db) => getOrder(db, orderRef), (data) => describeOrder(data.order)),
  );

  server.registerTool(
    "list_customers",
    {
      title: "List customers",
      description:
        "Page through the user's company's customers, in name order, with each one's ID, email and city. Use search to " +
        "find one by part of its name, email or city. Use it to find the customerId that list_orders and create_order " +
        "need. If nextCursor isn't null, pass it back as cursor with the same search for the next page.",
      inputSchema: ListCustomersInput,
      outputSchema: ListCustomersOutput,
      annotations: READ_ONLY,
    },
    (input) =>
      run(
        "list_customers",
        "read",
        (db) => listCustomers(db, input),
        (data) => {
          if (!data.customers.length) return input.search ? `No customers match "${input.search}".` : "This company has no customers yet.";
          const lines = data.customers.map((c) => `- #${c.customerId} ${c.name}, ${c.city} <${c.email}>`).join("\n");
          return `${data.customers.length} customer(s):\n${lines}${data.nextCursor ? "\nMore follow: call again with cursor." : ""}`;
        },
      ),
  );

  server.registerTool(
    "list_products",
    {
      title: "List products",
      description:
        "Page through the user's company's products, in name order, with each one's ID, SKU, category and today's list " +
        "price in PKR (the price create_order charges). Use search to find one by part of its name, SKU or category. " +
        "Use it to find the productId that list_orders and create_order need. If nextCursor isn't null, pass it back " +
        "as cursor with the same search for the next page.",
      inputSchema: ListProductsInput,
      outputSchema: ListProductsOutput,
      annotations: READ_ONLY,
    },
    (input) =>
      run(
        "list_products",
        "read",
        (db) => listProducts(db, input),
        (data) => {
          if (!data.products.length) return input.search ? `No products match "${input.search}".` : "This company has no products yet.";
          const lines = data.products.map((p) => `- #${p.productId} ${p.name} (${p.sku}, ${p.category}): ${money(p.listPrice)}`).join("\n");
          return `${data.products.length} product(s):\n${lines}${data.nextCursor ? "\nMore follow: call again with cursor." : ""}`;
        },
      ),
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales totals",
      description:
        "Chart the user's company's sales (a bar chart with a table view, in clients that show widgets). Use it for " +
        "totals, trends, rankings and comparisons: 'how much did we sell', 'best products', 'sales by month'. " +
        "Add up the user's company's sales by month, product, customer or category (groupBy), for a period (from, to " +
        "as YYYY-MM-DD; default: all sales). Returns the top groups (default 12, up to 24; for months, the latest ones) " +
        "with orders, units and revenue, everything else folded into others, and overall totals with the average " +
        "order value. Use it for 'how much did we sell…' questions instead of paging through list_orders. Amounts are in PKR.",
      inputSchema: GetSalesSummaryInput,
      outputSchema: GetSalesSummaryOutput,
      annotations: READ_ONLY,
      _meta: opensWidget(WIDGETS.salesChart.uri),
    },
    (input) =>
      run(
        "get_sales_summary",
        "read",
        (db) => salesSummary(db, input),
        (data) => {
          if (!data.period) return "This company has no sales yet.";
          const lines = data.groups.map((g) => `- ${g.label}: ${money(g.revenue)} (${g.orders} orders, ${g.units} units)`).join("\n");
          const others = data.others ? `\n- ${data.others.groups} other(s): ${money(data.others.revenue)}` : "";
          return (
            `Sales from ${data.period.from} to ${data.period.to}: ${money(data.totals.revenue)} from ${data.totals.orders} orders ` +
            `(average ${money(data.totals.averageOrderValue)}). By ${data.groupBy}:\n${lines}${others}`
          );
        },
      ),
  );

  // --- step 6: the write ------------------------------------------------------------------

  server.registerTool(
    "create_order",
    {
      title: "Record a new order",
      description:
        "Record a new sales order for the user's company: one customer (customerId, from list_customers) and 1 to 50 " +
        "lines of productId (from list_products) and quantity. Each line is charged today's list price; you can't set " +
        "prices. orderDate defaults to today and can't be in the future. Before calling, confirm the customer, the " +
        "products and the quantities with the user. Send an idempotencyKey you make up, and reuse it if you retry, so " +
        "a retry never records the order twice. The order and all its lines are saved together or not at all. If it " +
        "returns an error about the input, correct it and call again; if a customer or product was not found, look it " +
        "up again instead of guessing IDs.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      annotations: WRITE,
    },
    (input) =>
      run(
        "create_order",
        "write",
        (db) => createOrder(db, identity.userId, input),
        (data) =>
          (data.created ? "Recorded" : "Already recorded earlier with this idempotencyKey:") + ` ${describeOrder(data.order)}`,
      ),
  );

  // --- step 9: the order form -------------------------------------------------------------

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Open a form where the user records a new sales order themselves: they choose the customer and products, set " +
        "quantities and press Record order (in clients that show widgets). Use it when the user wants to enter, add or " +
        "record an order but hasn't given every detail, or asks for a form. It records nothing itself: the user's own " +
        "button press does, through create_order. To start the lists at particular customers or products, pass " +
        "customerSearch or productSearch. In clients without widgets, use create_order after confirming the details with the user.",
      inputSchema: OpenOrderFormInput,
      outputSchema: OpenOrderFormOutput,
      annotations: READ_ONLY,
      _meta: opensWidget(WIDGETS.orderForm.uri),
    },
    (input) =>
      run(
        "open_order_form",
        "read",
        async (db) => {
          // The same paged, company-scoped reads as list_customers and list_products: one page of each.
          const [c, p] = await Promise.all([
            listCustomers(db, ListCustomersInput.parse({ search: input.customerSearch, limit: 50 })),
            listProducts(db, ListProductsInput.parse({ search: input.productSearch, limit: 50 })),
          ]);
          return {
            customers: c.customers.map(({ customerId, name, city }) => ({ customerId, name, city })),
            products: p.products.map(({ productId, name, sku, listPrice }) => ({ productId, name, sku, listPrice })),
            today: todayUtc(),
          };
        },
        (data) =>
          `The order form is open with ${data.customers.length} customer(s) and ${data.products.length} product(s) to choose from. ` +
          "The user fills it in and presses Record order; nothing is recorded until then.",
      ),
  );
}

function describeOrder(order: OrderDetail): string {
  const lines = order.items.map((i) => `- ${i.quantity} x ${i.name} (${i.sku}) at ${money(i.unitPrice)} = ${money(i.lineTotal)}`).join("\n");
  return `Order ${order.orderRef} on ${order.orderDate} for ${order.customer.name} (${order.customer.city}), total ${money(order.total)}:\n${lines}`;
}
