// The cross-tenant suite (book lesson 19.12): act as one company and try every
// way across the line to another. Every attempt must fail.
//
// Three companies:
// - A, shared tier, demo data in the shared database;
// - B, shared tier, same IDs as A (so a query matching on ID alone would cross);
// - D, DEDICATED tier, demo data in its own database only (TEST_DEDICATED_DATABASE_URL),
//   reached through the HYPERDRIVE_ENTERPRISE binding.
// The dedicated-tier tests are skipped, loudly, until that second test database
// is configured; the shared-tier ones always run.
//
// Each test also checks the allowed path, because a query that ran with no
// company set returns nothing, and that bug would look like perfect isolation.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../../src/tenant/keys";
import { ListCustomersOutput, ListOrdersOutput } from "../../src/sales/order-schemas";
import { createTenantData } from "../../src/tenant/router";
import { newDedicatedUser, newSeededUser, setTier, withAppDb, withDedicatedAppDb, withDedicatedOwnerDb, withOwnerDb } from "../db";
import { addToCompany, connectAs, firstText, getAccessToken, removeFromCompany, signUp } from "../helpers";

type Seeded = Awaited<ReturnType<typeof newSeededUser>>;
const hasDedicated = /^postgres(ql)?:\/\//.test(env.TEST_DEDICATED_DATABASE_URL ?? "");

/** Renames the company's customer 1 to a marker only it has, and adds an order only it has, in whichever database holds it. */
async function mark(orgId: string, marker: string, dedicated = false): Promise<void> {
  const run = dedicated ? withDedicatedOwnerDb : withOwnerDb;
  await run(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("UPDATE customers SET name = $2 WHERE org_id = $1 AND customer_id = 1", [orgId, marker]);
    await db.query(
      "INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) VALUES ($1, 800001, $2, 1, '2025-12-30')",
      [orgId, `SO-ONLY-${marker}`],
    );
    await db.query("COMMIT");
  });
}

const customersMatching = async (client: Seeded["client"], search: string) =>
  ListCustomersOutput.parse((await client.callTool({ name: "list_customers", arguments: { search } })).structuredContent).customers;

describe("shared tier: two companies in the same tables", () => {
  let a: Seeded;
  let b: Seeded;
  const A = `XA${crypto.randomUUID().slice(0, 6)}`;
  const B = `XB${crypto.randomUUID().slice(0, 6)}`;

  beforeAll(async () => {
    [a, b] = await Promise.all([newSeededUser("xt-a"), newSeededUser("xt-b")]);
    await mark(a.user.personalOrgId, A);
    await mark(b.user.personalOrgId, B);
  });
  afterAll(async () => {
    await a.client.close();
    await b.client.close();
  });

  it("each sees its own marker and never the other's", async () => {
    expect((await customersMatching(a.client, A)).map((c) => c.name)).toEqual([A]);
    expect(await customersMatching(a.client, B)).toEqual([]);
    expect(await customersMatching(b.client, A)).toEqual([]);
  });

  it("a guessed order number of B's is 'not found', exactly like one nobody has", async () => {
    const own = await a.client.callTool({ name: "get_order", arguments: { orderRef: `SO-ONLY-${A}` } });
    expect(own.isError, firstText(own)).toBeFalsy();
    const theirs = await a.client.callTool({ name: "get_order", arguments: { orderRef: `SO-ONLY-${B}` } });
    const nobody = await a.client.callTool({ name: "get_order", arguments: { orderRef: "SO-NOBODY-XT" } });
    expect(theirs.isError).toBe(true);
    expect(firstText(theirs).replace(`SO-ONLY-${B}`, "<ref>")).toBe(firstText(nobody).replace("SO-NOBODY-XT", "<ref>"));
  });

  it("a query with its WHERE clause removed still sees one company only: row-level security blocks the rest", async () => {
    // The planted bug: no org_id filter at all, through the same router the tools use.
    const data = createTenantData({ HYPERDRIVE: env.HYPERDRIVE }, a.user.personalOrgId);
    const seen = await data.run(async (db) => (await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders")).rows);
    expect(seen).toEqual([{ org_id: a.user.personalOrgId }]);
    // And as the connector role directly, with A set: every business table.
    await withAppDb(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.user.personalOrgId]);
      for (const table of ["customers", "products", "orders", "order_items", "categories", "company_settings", "tenants"]) {
        const { rows } = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`);
        for (const row of rows) expect(row.org_id, table).toBe(a.user.personalOrgId);
      }
      await db.query("ROLLBACK");
    });
  });

  it("settings and their KV cache entries are per company: B's cached settings never reach A", async () => {
    const bKey = tenantKey({ orgId: b.user.personalOrgId }, "settings");
    // Plant B's settings straight in KV, as if B had read them: a distinctive value A must never see.
    await env.TENANT_KV.put(bKey, JSON.stringify({ currency: "JPY", fiscalYearStartMonth: 4, salesThreshold: 777777, updatedAt: "2026-01-01T00:00:00.000Z" }));
    const fromA = await a.client.callTool({ name: "get_company_settings", arguments: {} });
    expect(fromA.isError, firstText(fromA)).toBeFalsy();
    expect(JSON.stringify(fromA)).not.toContain("777777");
    expect(JSON.stringify(fromA)).not.toContain("JPY");

    // A's change clears A's entry only.
    expect((await a.client.callTool({ name: "update_company_settings", arguments: { salesThreshold: 5 } })).isError).toBeFalsy();
    expect(await env.TENANT_KV.get(bKey, "json")).toMatchObject({ salesThreshold: 777777 });
    await env.TENANT_KV.delete(bKey);
  });

  it("has no resources or prompts to guess at: a made-up resource URI is refused", async () => {
    await expect(a.client.readResource({ uri: `stockroom://orders/${b.user.personalOrgId}/1` })).rejects.toThrow();
  });

  it("a member removed from B's company loses B's data on the next call, with the same token", async () => {
    const visitor = await signUp("xt-visitor");
    await addToCompany(visitor.id, b.user.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(visitor, b.user.personalOrgId));
    expect((await customersMatching(client, B)).map((c) => c.name)).toEqual([B]);

    await removeFromCompany(visitor.id, b.user.personalOrgId);
    await expect(client.callTool({ name: "list_customers", arguments: { search: B } })).rejects.toThrow();
    await client.close().catch(() => {});
  });

  it("a dedicated row naming a binding this Worker lacks fails closed: no fallback to the shared rows", async () => {
    const stranded = await newSeededUser("xt-stranded");
    await setTier(stranded.user.personalOrgId, "dedicated", "HYPERDRIVE_NOT_CONFIGURED");
    const result = await stranded.client.callTool({ name: "list_customers", arguments: { limit: 5 } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("can't be reached");
    expect(result.structuredContent).toBeUndefined();
    await stranded.client.close();
  });
});

describe.skipIf(!hasDedicated)("dedicated tier: a company with its own database (needs TEST_DEDICATED_DATABASE_URL)", () => {
  let a: Seeded;
  let d: Seeded;
  const A = `DA${crypto.randomUUID().slice(0, 6)}`;
  const D = `DD${crypto.randomUUID().slice(0, 6)}`;

  beforeAll(async () => {
    [a, d] = await Promise.all([newSeededUser("dt-a"), newDedicatedUser("dt-d")]);
    await mark(a.user.personalOrgId, A);
    await mark(d.user.personalOrgId, D, true);
  });
  afterAll(async () => {
    await a.client.close();
    await d.client.close();
  });

  it("routes the dedicated company to its own database: its rows are there and nowhere in the shared one", async () => {
    expect((await customersMatching(d.client, D)).map((c) => c.name)).toEqual([D]);
    const inShared = await withOwnerDb((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [d.user.personalOrgId]));
    expect(inShared.rows[0]!.n).toBe(0);
    expect(await createTenantData(env as unknown as Record<string, unknown>, d.user.personalOrgId).route()).toEqual({
      tier: "dedicated",
      binding: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("the tools are the same for both tiers: nothing in them shows which database they use", async () => {
    const shape = async (client: Seeded["client"]) => (await client.listTools()).tools.map((t) => [t.name, t.inputSchema]);
    expect(await shape(d.client)).toEqual(await shape(a.client));
  });

  it("neither company sees the other's marker or order numbers", async () => {
    expect(await customersMatching(a.client, D)).toEqual([]);
    expect(await customersMatching(d.client, A)).toEqual([]);
    for (const [client, ref] of [[a.client, `SO-ONLY-${D}`], [d.client, `SO-ONLY-${A}`]] as const) {
      const result = await client.callTool({ name: "get_order", arguments: { orderRef: ref } });
      expect(result.isError).toBe(true);
    }
  });

  it("an order the dedicated company records lands in its database only", async () => {
    const created = await d.client.callTool({ name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 2 }] } });
    expect(created.isError, firstText(created)).toBeFalsy();
    const dedicatedCount = await withDedicatedOwnerDb((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [d.user.personalOrgId]));
    const sharedCount = await withOwnerDb((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [d.user.personalOrgId]));
    expect(dedicatedCount.rows[0]!.n).toBeGreaterThan(0);
    expect(sharedCount.rows[0]!.n).toBe(0);
    const aOrders = ListOrdersOutput.parse((await a.client.callTool({ name: "list_orders", arguments: { limit: 50 } })).structuredContent);
    expect(JSON.stringify(aOrders)).not.toContain(D);
  });

  it("row-level security still applies inside the dedicated database: another company set sees nothing there", async () => {
    await withDedicatedAppDb(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.user.personalOrgId]);
      const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM customers");
      expect(rows[0]!.n).toBe(0);
      await db.query("ROLLBACK");
    });
  });

  it("settings live in the dedicated database too, and A's never mix with D's", async () => {
    expect((await d.client.callTool({ name: "update_company_settings", arguments: { currency: "EUR" } })).isError).toBeFalsy();
    const inDedicated = await withDedicatedOwnerDb((db) => db.query("SELECT 1 FROM company_settings WHERE org_id = $1", [d.user.personalOrgId]));
    const inShared = await withOwnerDb((db) => db.query("SELECT 1 FROM company_settings WHERE org_id = $1", [d.user.personalOrgId]));
    expect(inDedicated.rowCount).toBe(1);
    expect(inShared.rowCount).toBe(0);
    expect(JSON.stringify((await a.client.callTool({ name: "get_company_settings", arguments: {} })).structuredContent)).not.toContain("EUR");
  });
});
