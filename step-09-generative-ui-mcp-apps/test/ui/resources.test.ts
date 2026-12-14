// The MCP Apps widgets (step 09), through the MCP client as Claude and ChatGPT reach them:
// - each ui:// resource is listed and served as ONE self-contained HTML file with the
//   MCP Apps MIME type, and asks for no network access;
// - each widget tool names its widget in _meta.ui.resourceUri (and the older
//   ui/resourceUri key, for hosts that still read it);
// - every widget tool still returns a text summary and structuredContent, so a client
//   that doesn't render widgets still gets a full answer;
// - the resources need a signed-in connection, like everything else on /mcp.
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../../src/ui/resources";
import { newSeededUser } from "../db";
import { firstText, MCP_URL, workerFetch } from "../helpers";

type McpClient = Awaited<ReturnType<typeof newSeededUser>>["client"];
let client: McpClient;

beforeAll(async () => {
  ({ client } = await newSeededUser("widgets"));
});

/** Which widget each tool opens. */
const LINKS: Record<string, string> = {
  list_orders: WIDGETS.ordersTable.uri,
  get_sales_summary: WIDGETS.salesChart.uri,
  open_order_form: WIDGETS.orderForm.uri,
};

describe("widgets as ui:// resources", () => {
  it("lists the three widgets with the MCP Apps MIME type", async () => {
    const { resources } = await client.listResources();
    const ui = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(ui.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const r of ui) expect(r.mimeType, r.uri).toBe(RESOURCE_MIME_TYPE);
  });

  it("serves each as one self-contained HTML file that loads nothing from outside", async () => {
    for (const widget of Object.values(WIDGETS)) {
      const { contents } = await client.readResource({ uri: widget.uri });
      expect(contents, widget.uri).toHaveLength(1);
      const item = contents[0] as { uri: string; mimeType?: string; text?: string; _meta?: Record<string, unknown> };
      expect(item.mimeType).toBe(RESOURCE_MIME_TYPE);
      const html = item.text ?? "";
      expect(html, widget.uri).toMatch(/^<!doctype html>/i);
      expect(html).toContain('<div id="root">');
      // React and the code are inlined: no <script src> or stylesheet from anywhere.
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["'][^>]+href=/i);
      // The frame may reach no other domain.
      expect(item._meta).toEqual({ ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } });
      // Small enough to load fast in the chat.
      expect(html.length).toBeLessThan(600_000);
    }
  });

  it("links each widget tool to its widget, under both metadata keys", async () => {
    const { tools } = await client.listTools();
    for (const [name, uri] of Object.entries(LINKS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      const meta = tool!._meta as { ui?: { resourceUri?: string }; [k: string]: unknown };
      expect(meta.ui?.resourceUri, name).toBe(uri);
      expect(meta[RESOURCE_URI_META_KEY], name).toBe(uri);
    }
    // No other tool opens a widget: the model chooses between exactly these three screens.
    const others = tools.filter((t) => !(t.name in LINKS) && (t._meta as { ui?: unknown } | undefined)?.ui);
    expect(others.map((t) => t.name)).toEqual([]);
  });

  it("still answers in text and structuredContent for clients without widgets", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["list_orders", { limit: 5 }],
      ["get_sales_summary", { groupBy: "month", top: 6 }],
      ["open_order_form", {}],
    ];
    for (const [name, args] of calls) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name}: ${firstText(result)}`).toBeFalsy();
      expect(firstText(result).length, name).toBeGreaterThan(20);
      expect(result.structuredContent, name).toBeTypeOf("object");
    }
  });

  it("opens the order form with this company's customers and products, at most 50 each", async () => {
    const result = await client.callTool({ name: "open_order_form", arguments: {} });
    const form = result.structuredContent as { customers: unknown[]; products: unknown[]; today: string };
    expect(form.customers.length).toBeGreaterThan(0);
    expect(form.customers.length).toBeLessThanOrEqual(50);
    expect(form.products.length).toBeGreaterThan(0);
    expect(form.products.length).toBeLessThanOrEqual(50);
    expect(form.today).toBe(new Date().toISOString().slice(0, 10));
  });

  it("refuses to serve a widget without a signed-in connection", async () => {
    const response = await workerFetch(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: WIDGETS.ordersTable.uri } }),
    });
    expect(response.status).toBe(401);
  });
});
