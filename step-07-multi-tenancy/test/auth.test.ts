// Sign-in and token handling: what an AI app sees before and after OAuth.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth";
import {
  connectAs,
  decodeJwt,
  getAccessToken,
  MCP_URL,
  ORIGIN,
  signUp,
  workerFetch,
} from "./helpers";

const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

function postMcp(token?: string, body = LIST_TOOLS): Promise<Response> {
  return workerFetch(MCP_URL.href, {
    method: "POST",
    headers: { ...MCP_HEADERS, ...(token && { authorization: `Bearer ${token}` }) },
    body,
  });
}

/** Signs a JWT with the server's own key, so only the claim we change is wrong. */
async function signToken(claims: Record<string, unknown>): Promise<string> {
  const { token } = await createAuth(env).api.signJWT({ body: { payload: claims } });
  return token;
}

async function validClaims(): Promise<Record<string, unknown>> {
  const user = await signUp("claims");
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `${ORIGIN}/api/auth`,
    aud: MCP_URL.href,
    sub: user.id,
    azp: "test-client",
    org_id: user.personalOrgId,
    scope: "sales:read members:read",
    iat: now,
    exp: now + 600,
  };
}

describe("discovery and the first 401", () => {
  it("answers /mcp without a token with 401 and a WWW-Authenticate header pointing at the resource metadata", async () => {
    const response = await postMcp();
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(challenge).toContain('scope="sales:read sales:write members:read company:manage"');
  });

  it("serves protected-resource metadata naming /mcp and our authorization server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const response = await workerFetch(path);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toMatchObject({
        resource: MCP_URL.href,
        authorization_servers: [`${ORIGIN}/api/auth`],
        scopes_supported: ["sales:read", "sales:write", "members:read", "company:manage"],
      });
    }
  });

  it("serves authorization-server metadata that prefers CIMD, keeps DCR as a fallback, and requires PKCE", async () => {
    const response = await workerFetch("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: `${ORIGIN}/api/auth`,
      client_id_metadata_document_supported: true,
      registration_endpoint: `${ORIGIN}/api/auth/oauth2/register`,
      code_challenge_methods_supported: ["S256"],
    });
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
  });
});

describe("access tokens", () => {
  it("issues a token bound to /mcp, carrying the user, the chosen company and the granted scopes", async () => {
    const user = await signUp("token");
    const claims = decodeJwt(await getAccessToken(user));
    expect(claims.aud === MCP_URL.href || (Array.isArray(claims.aud) && claims.aud.includes(MCP_URL.href))).toBe(true);
    expect(claims).toMatchObject({ sub: user.id, org_id: user.personalOrgId, iss: `${ORIGIN}/api/auth` });
    expect(String(claims.scope).split(" ")).toEqual(expect.arrayContaining(["sales:read", "members:read"]));
  });

  it("accepts a valid token", async () => {
    const response = await postMcp(await signToken(await validClaims()));
    expect(response.status).toBe(200);
  });

  it("refuses a token issued for a different resource (wrong audience)", async () => {
    const claims = await validClaims();
    const response = await postMcp(await signToken({ ...claims, aud: "https://other-server.example/mcp" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("refuses an expired token", async () => {
    const claims = await validClaims();
    const now = Math.floor(Date.now() / 1000);
    const response = await postMcp(await signToken({ ...claims, iat: now - 7200, exp: now - 3600 }));
    expect(response.status).toBe(401);
  });

  it("refuses a token whose signature was tampered with", async () => {
    const token = await signToken(await validClaims());
    const [header, payload, signature] = token.split(".");
    const forged = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    forged.org_id = "someone-elses-company";
    const forgedPayload = btoa(JSON.stringify(forged)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const response = await postMcp(`${header}.${forgedPayload}.${signature}`);
    expect(response.status).toBe(401);
  });

  it("refuses a token from another issuer, even if its signature checks out", async () => {
    const claims = await validClaims();
    const response = await postMcp(await signToken({ ...claims, iss: "https://evil.example" }));
    expect(response.status).toBe(401);
  });

  it("refuses a token without a company with a clear 403", async () => {
    const { org_id: _omit, ...claims } = await validClaims();
    const response = await postMcp(await signToken(claims));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("doesn't name a company");
  });

  it("refuses a token for a company the user doesn't belong to", async () => {
    const claims = await validClaims();
    const stranger = await signUp("stranger");
    const response = await postMcp(await signToken({ ...claims, org_id: stranger.personalOrgId }));
    expect(response.status).toBe(403);
  });
});

describe("scopes per tool (step-up)", () => {
  it("answers a sales tool call without sales:read with 403 insufficient_scope naming the missing scope", async () => {
    const claims = await validClaims();
    const token = await signToken({ ...claims, scope: "members:read" });
    const response = await postMcp(
      token,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "describe_schema", arguments: {} },
      }),
    );
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain("sales:read");
  });

  it("still lets that token use the tool its scope covers", async () => {
    const claims = await validClaims();
    const client = await connectAs(await signToken({ ...claims, scope: "members:read" }));
    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it("only grants the scopes the user approved: a token asked for without sales:read can't read sales", async () => {
    const user = await signUp("narrow");
    const token = await getAccessToken(user, user.personalOrgId, "openid members:read");
    expect(decodeJwt(token).scope).toBe("openid members:read");
    const response = await postMcp(
      token,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "answer_business_question", arguments: { question: "top_customers" } },
      }),
    );
    expect(response.status).toBe(403);
  });
});

describe("sign-up", () => {
  it("gives every new user a personal company in which they are the admin", async () => {
    const user = await signUp("fresh");
    const row = await env.AUTH_DB.prepare(
      'SELECT m."role" AS role, o."name" AS name FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ?1',
    )
      .bind(user.id)
      .first<{ role: string; name: string }>();
    expect(row).toEqual({ role: "admin", name: "fresh's company" });
  });

  it("refuses a short password", async () => {
    const response = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x", email: "short-password@example.com", password: "short" }),
    });
    expect(response.status).toBe(400);
  });
});
