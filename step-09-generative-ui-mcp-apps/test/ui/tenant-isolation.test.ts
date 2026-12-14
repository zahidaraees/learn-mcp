// Tenant isolation for the widgets (step 09).
//
// A widget is two things, and each must be safe:
// - The HTML (ui:// resource) carries no data: it is byte-for-byte the same for
//   company A and company B, and contains neither company's markers.
// - The data arrives only in the tool results a widget opens with or calls back
//   for (list_orders, get_sales_summary, open_order_form, list_customers,
//   list_products, create_order), each checked for the caller's company. So a
//   member of A, using any widget's tools with any arguments, never sees B's rows.
// A widget can't widen anyone's rights: open_order_form needs the same sales:write
// scope and "sales: create" permission as create_order itself.
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../../src/ui/resources";
import { newDedicatedUser, newSeededUser } from "../db";
import { connectAs, firstText, getAccessToken } from "../helpers";
import { bSecrets, B_ONLY, twoCompanies, type Company } from "../two-companies";

let a: Company;
let b: Company;

beforeAll(async () => {
  ({ a, b } = await twoCompanies());
});

describe("widget tenant isolation", () => {
  it("serves the same data-free HTML to every company", async () => {
    for (const widget of Object.values(WIDGETS)) {
      const read = async (c: Company) => ((await c.client.readResource({ uri: widget.uri })).contents[0] as { text?: string }).text ?? "";
      const [forA, forB] = await Promise.all([read(a), read(b)]);
      expect(forA, widget.uri).toBe(forB);
      for (const secret of [a.marker, b.marker, ...bSecrets(b)]) expect(forA, widget.uri).not.toContain(secret);
    }
  });

  it("never shows A any of B's rows through a widget's tools", async () => {
    const secrets = [...bSecrets(b), b.user.email];
    // What each widget opens with, and what its buttons call back for.
    const calls: Array<[string, Record<string, unknown>]> = [
      ["list_orders", { limit: 50 }],
      ["list_orders", { customerId: B_ONLY.customerId }],
      ["get_sales_summary", { groupBy: "customer", top: 24 }],
      ["get_sales_summary", { groupBy: "product", top: 24 }],
      ["open_order_form", {}],
      ["open_order_form", { customerSearch: "MARKER", productSearch: "ONLY" }],
      ["list_customers", { search: "MARKER", limit: 50 }],
      ["list_products", { search: "ONLY", limit: 50 }],
    ];
    for (const [name, args] of calls) {
      const result = await a.client.callTool({ name, arguments: args });
      let seen = `${firstText(result)}\n${JSON.stringify(result.structuredContent ?? {})}`;
      for (const value of Object.values(args)) if (typeof value === "string") seen = seen.replaceAll(value, "<asked>");
      for (const secret of secrets) expect(seen, `${name} ${JSON.stringify(args)} showed "${secret}"`).not.toContain(secret);
    }
  }, 120_000);

  it("fills A's order form with A's own customers and products only", async () => {
    const form = (await a.client.callTool({ name: "open_order_form", arguments: { customerSearch: "MARKER" } })).structuredContent as {
      customers: Array<{ customerId: number; name: string }>;
      products: Array<{ productId: number }>;
    };
    expect(form.customers.map((c) => c.name)).toEqual([a.marker]);
    expect(form.products.map((p) => p.productId)).not.toContain(B_ONLY.productId);
  });

  it("refuses the order form to a connection that can't record orders", async () => {
    const readOnly = await connectAs(await getAccessToken(a.user, a.orgId, "openid sales:read"));
    // The scope check happens before the tool runs: a 403 that asks for sales:write.
    await expect(readOnly.callTool({ name: "open_order_form", arguments: {} })).rejects.toThrow(/403|insufficient_scope|sales:write/i);
    await readOnly.close();
  });

  it("opens the form for a dedicated-tier company from its own database", async () => {
    const { client } = await newDedicatedUser("widget-dedicated");
    const result = await client.callTool({ name: "open_order_form", arguments: {} });
    expect(result.isError, firstText(result)).toBeFalsy();
    expect((result.structuredContent as { customers: unknown[] }).customers.length).toBeGreaterThan(0);
  });

  it("finds nothing when a third company searches the form for B's marker", async () => {
    const { client } = await newSeededUser("widget-third");
    const result = await client.callTool({ name: "open_order_form", arguments: { customerSearch: b.marker } });
    expect((result.structuredContent as { customers: unknown[] }).customers).toEqual([]);
  });
});
