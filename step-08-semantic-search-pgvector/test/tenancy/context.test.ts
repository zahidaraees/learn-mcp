// One tenant context per request (src/tenant/context.ts): the company comes only
// from the verified token, and membership and role are re-read from D1 on every
// request. These tests use the D1 tools only, so they need no Neon database
// (npm run test:unit runs them too).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/auth";
import { TOOL_ACCESS } from "../../src/auth/permissions";
import { ListMyCompaniesOutput } from "../../src/company/tools";
import {
  addToCompany,
  connectAs,
  firstText,
  getAccessToken,
  MCP_URL,
  ORIGIN,
  removeFromCompany,
  setRole,
  signUp,
  workerFetch,
} from "../helpers";

/** A token signed with the server's own key: only the claims we choose differ from a real one. */
async function signToken(claims: Record<string, unknown>): Promise<string> {
  const { token } = await createAuth(env).api.signJWT({ body: { payload: claims } });
  return token;
}

function claimsFor(userId: string, orgId: string): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `${ORIGIN}/api/auth`,
    aud: MCP_URL.href,
    sub: userId,
    azp: "test-client",
    org_id: orgId,
    scope: "sales:read members:read company:manage",
    iat: now,
    exp: now + 600,
  };
}

async function listTools(token: string): Promise<Response> {
  return workerFetch(MCP_URL.href, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("the company comes only from the verified token", () => {
  it("refuses a token for a company the user doesn't belong to, even one signed by this server", async () => {
    const a = await signUp("ctx-a");
    const b = await signUp("ctx-b");
    // A real signature and audience, but the company is B's: membership decides, not the token alone.
    const response = await listTools(await signToken(claimsFor(a.id, b.personalOrgId)));
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/no longer a member/);
  });

  it("can't be switched at sign-in to a company the user doesn't belong to", async () => {
    const a = await signUp("ctx-switch-a");
    const b = await signUp("ctx-switch-b");
    const setActive = await workerFetch("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: a.cookie },
      body: JSON.stringify({ organizationId: b.personalOrgId }),
    });
    expect(setActive.status).toBeGreaterThanOrEqual(400);
    // And the whole OAuth flow for B's company fails for A.
    await expect(getAccessToken(a, b.personalOrgId)).rejects.toThrow();
  });

  it("offers no tool input that could name a company or a user", async () => {
    const a = await signUp("ctx-schema");
    const client = await connectAs(await getAccessToken(a));
    const { tools } = await client.listTools();
    // Every tool the server has is listed, so a new tool can't skip this check.
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_ACCESS).sort());
    for (const tool of tools) {
      const props = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
      expect(props.filter((p) => /org|company|tenant|user|account/i.test(p)), tool.name).toEqual([]);
    }
    await client.close();
  });

  it("refuses a tool argument that names another company, and still answers only for the token's company", async () => {
    const a = await signUp("ctx-arg-a");
    const b = await signUp("ctx-arg-b");
    const client = await connectAs(await getAccessToken(a));

    // strictObject: an extra argument is an error, not silently used or ignored.
    const named = await client.callTool({ name: "list_my_companies", arguments: { orgId: b.personalOrgId } });
    expect(named.isError).toBe(true);
    expect(JSON.stringify(named)).not.toContain(b.email);

    // list_company_members (step 4, a plain z.object) drops the unknown key: the answer is A's, never B's.
    const members = await client.callTool({ name: "list_company_members", arguments: { organizationId: b.personalOrgId } });
    expect(JSON.stringify(members)).toContain(a.email);
    expect(JSON.stringify(members)).not.toContain(b.email);
    await client.close();
  });
});

describe("membership and role are checked on every request", () => {
  it("cuts off a removed member's still-valid token on the very next call", async () => {
    const owner = await signUp("ctx-owner");
    const leaver = await signUp("ctx-leaver");
    await addToCompany(leaver.id, owner.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(leaver, owner.personalOrgId));
    expect((await client.callTool({ name: "list_my_companies", arguments: {} })).isError).toBeFalsy();

    await removeFromCompany(leaver.id, owner.personalOrgId);
    await expect(client.callTool({ name: "list_my_companies", arguments: {} })).rejects.toThrow();
    await client.close().catch(() => {});
  });

  it("refuses a demoted admin's admin-only call on the very next request", async () => {
    const owner = await signUp("ctx-owner2");
    const admin = await signUp("ctx-demoted");
    await addToCompany(admin.id, owner.personalOrgId, "admin");
    const client = await connectAs(await getAccessToken(admin, owner.personalOrgId));

    const before = await client.callTool({ name: "invite_member", arguments: { email: "first-invite@example.com" } });
    expect(before.isError, firstText(before)).toBeFalsy();

    await setRole(admin.id, owner.personalOrgId, "member");
    for (const [name, args] of [
      ["invite_member", { email: "second-invite@example.com" }],
      ["remove_member", { email: owner.email }],
      ["update_company_settings", { currency: "USD" }],
    ] as const) {
      const after = await client.callTool({ name, arguments: args });
      expect(after.isError, name).toBe(true);
      expect(firstText(after), name).toContain("403 Forbidden");
    }
    await client.close();
  });
});

describe("list_my_companies", () => {
  it("lists only the caller's own companies, marks the current one, shows no IDs, and says how to switch", async () => {
    const owner = await signUp("ctx-list-owner");
    const twoHats = await signUp("ctx-two-hats");
    const stranger = await signUp("ctx-stranger");
    await addToCompany(twoHats.id, owner.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(twoHats, owner.personalOrgId));

    const result = await client.callTool({ name: "list_my_companies", arguments: {} });
    expect(result.isError, firstText(result)).toBeFalsy();
    const { companies } = ListMyCompaniesOutput.parse(result.structuredContent);
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([expect.objectContaining({ role: "member" })]);
    expect(companies.filter((c) => !c.current)).toEqual([expect.objectContaining({ role: "admin" })]);
    const shown = JSON.stringify(result);
    for (const id of [owner.personalOrgId, twoHats.personalOrgId, stranger.personalOrgId]) expect(shown).not.toContain(id);
    expect(firstText(result)).toMatch(/reconnect/i);
    await client.close();
  });
});
