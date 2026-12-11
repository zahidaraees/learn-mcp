// Per-company settings (src/company/settings.ts): stored in Neon under
// row-level security, cached in KV under org:<orgId>:settings, cleared on update,
// changed by admins only.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, GetCompanySettingsOutput, UpdateCompanySettingsOutput } from "../../src/company/settings";
import { tenantKey } from "../../src/tenant/keys";
import { addToCompany, connectAs, firstText, getAccessToken, newConnectedUser, signUp } from "../helpers";

describe("company settings", () => {
  it("starts from the defaults, and a member may read them but not change them", async () => {
    const owner = await signUp("set-owner");
    const member = await signUp("set-member");
    await addToCompany(member.id, owner.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(member, owner.personalOrgId));

    const read = await client.callTool({ name: "get_company_settings", arguments: {} });
    expect(read.isError, firstText(read)).toBeFalsy();
    expect(GetCompanySettingsOutput.parse(read.structuredContent)).toMatchObject({ settings: DEFAULT_SETTINGS, isDefault: true });

    const write = await client.callTool({ name: "update_company_settings", arguments: { currency: "USD" } });
    expect(write.isError).toBe(true);
    expect(firstText(write)).toContain("403 Forbidden");
    await client.close();
  });

  it("lets an admin change them, clears the company's cache entry, and refills it on the next read", async () => {
    const { user, client } = await newConnectedUser("set-admin");
    const key = tenantKey({ orgId: user.personalOrgId }, "settings");

    await client.callTool({ name: "get_company_settings", arguments: {} });
    expect(await env.TENANT_KV.get(key, "json")).toMatchObject({ currency: DEFAULT_SETTINGS.currency });

    const updated = await client.callTool({ name: "update_company_settings", arguments: { currency: "USD", fiscalYearStartMonth: 1 } });
    expect(updated.isError, firstText(updated)).toBeFalsy();
    expect(UpdateCompanySettingsOutput.parse(updated.structuredContent)).toMatchObject({
      settings: { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: DEFAULT_SETTINGS.salesThreshold },
      changed: ["currency", "fiscalYearStartMonth"],
    });
    expect(await env.TENANT_KV.get(key)).toBeNull();

    const read = GetCompanySettingsOutput.parse((await client.callTool({ name: "get_company_settings", arguments: {} })).structuredContent);
    expect(read).toMatchObject({ settings: { currency: "USD", fiscalYearStartMonth: 1 }, isDefault: false });
    expect(await env.TENANT_KV.get(key, "json")).toMatchObject({ currency: "USD" });
    await client.close();
  });

  it("refuses bad values and an empty change with clear messages", async () => {
    const { client } = await newConnectedUser("set-bad");
    for (const args of [{ currency: "usd" }, { fiscalYearStartMonth: 13 }, { salesThreshold: -1 }, {}]) {
      const result = await client.callTool({ name: "update_company_settings", arguments: args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    await client.close();
  });
});
