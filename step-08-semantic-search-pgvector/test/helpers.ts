// Test helpers: real users, real companies and real access tokens, obtained
// through the same OAuth flow Claude and ChatGPT use (register an app, sign in,
// choose a company, consent, exchange the code), all against the Worker's own
// fetch handler in the Workers runtime.
import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect } from "vitest";

export const ORIGIN = "http://localhost";
export const MCP_URL = new URL(`${ORIGIN}/mcp`);
export const REDIRECT_URI = "https://client.example/callback";
export const ALL_SCOPES = "openid profile email offline_access sales:read sales:write members:read company:manage";

/** Calls the Worker directly. Adds Host (a built Request has none) and Origin (our pages always send it). */
export function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(typeof input === "string" && input.startsWith("/") ? `${ORIGIN}${input}` : input, init);
  const headers = new Headers(request.headers);
  headers.set("host", new URL(request.url).host);
  if (request.method !== "GET" && request.method !== "HEAD" && !headers.has("origin")) headers.set("origin", ORIGIN);
  // Better Auth rate-limits sign-up and sign-in per client IP (a few per 10 s),
  // which these tests would hit. Each test request comes from its own address,
  // as many different people's requests would. A test of the limit itself sets it.
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", randomIp());
  // cf's generated types mark the default export optional, so check it once here.
  const worker = exports.default;
  if (!worker) throw new Error("The Worker under test has no default export (src/index.ts).");
  return worker.fetch(new Request(request, { headers, redirect: "manual" }));
}

function randomIp(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

let counter = 0;
/** A unique email per call, so tests never depend on each other's data. */
export function uniqueEmail(label: string): string {
  counter += 1;
  return `${label}-${Date.now().toString(36)}-${counter}-${crypto.randomUUID().slice(0, 8)}@example.com`;
}

export interface TestUser {
  id: string;
  email: string;
  cookie: string;
  /** The personal company created at sign-up. */
  personalOrgId: string;
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function postJson(path: string, body: unknown, cookie?: string): Promise<Response> {
  return workerFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
}

/** Signs up a new user through Better Auth, exactly as /sign-in does. */
export async function signUp(label = "user"): Promise<TestUser> {
  const email = uniqueEmail(label);
  const response = await postJson("/api/auth/sign-up/email", { name: label, email, password: "correct-horse-battery" });
  expect(response.status, await response.clone().text()).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  const row = await env.AUTH_DB.prepare('SELECT "organizationId" AS id FROM "member" WHERE "userId" = ?1')
    .bind(user.id)
    .first<{ id: string }>();
  expect(row, "a personal company is created on sign-up").not.toBeNull();
  return { id: user.id, email, cookie: cookieFrom(response), personalOrgId: row!.id };
}

/** Adds an existing user to a company with a role, straight in D1 (what /account does through Better Auth). */
export async function addToCompany(userId: string, orgId: string, role: "member" | "admin"): Promise<void> {
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)',
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export async function setRole(userId: string, orgId: string, role: "member" | "admin"): Promise<void> {
  await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
    .bind(role, userId, orgId)
    .run();
}

export async function removeFromCompany(userId: string, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(userId, orgId).run();
}

/** Registers a public test app with Dynamic Client Registration. */
export async function registerClient(): Promise<string> {
  const response = await postJson("/api/auth/oauth2/register", {
    client_name: "Test MCP client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

function queryOf(location: string): string {
  return new URL(location, ORIGIN).search.slice(1);
}

/**
 * Runs the whole authorization-code flow for `user`, connecting as `orgId`,
 * and returns the access token. Each step is the call our pages make.
 */
export async function getAccessToken(
  user: TestUser,
  orgId: string = user.personalOrgId,
  scope: string = ALL_SCOPES,
): Promise<string> {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkce();
  const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL.href,
  }).toString();

  // 1. Signed in already (cookie), so we land on /choose-company.
  const step1 = await workerFetch(authorize.href, { headers: { cookie: user.cookie } });
  const toChoose = step1.headers.get("location") ?? "";
  expect(toChoose, `expected a redirect to /choose-company, got ${step1.status}`).toContain("/choose-company?");

  // 2. Choose the company, then continue.
  const setActive = await postJson("/api/auth/organization/set-active", { organizationId: orgId }, user.cookie);
  expect(setActive.status, await setActive.clone().text()).toBe(200);
  const cookie = [user.cookie, cookieFrom(setActive)].filter(Boolean).join("; ");
  const cont = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: queryOf(toChoose) }, cookie);
  expect(cont.status, await cont.clone().text()).toBe(200);
  const toConsent = ((await cont.json()) as { url: string }).url;
  expect(toConsent).toContain("/consent?");

  // 3. Consent.
  const consent = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: queryOf(toConsent) }, cookie);
  expect(consent.status, await consent.clone().text()).toBe(200);
  const callback = new URL(((await consent.json()) as { url: string }).url);
  const code = callback.searchParams.get("code");
  expect(code, callback.href).toBeTruthy();

  // 4. Exchange the code for tokens, as the AI app does.
  const token = await workerFetch("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: MCP_URL.href,
    }),
  });
  expect(token.status, await token.clone().text()).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

/** An MCP client that sends this bearer token on every request. */
export async function connectAs(accessToken: string, name = "step-08-test"): Promise<Client> {
  const client = new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  const authedFetch = (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set("authorization", `Bearer ${accessToken}`);
    return workerFetch(request);
  };
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: authedFetch }));
  return client;
}

/** A new user, signed in through OAuth, with an MCP client ready to call tools. */
export async function newConnectedUser(label = "user"): Promise<{ user: TestUser; token: string; client: Client }> {
  const user = await signUp(label);
  const token = await getAccessToken(user);
  const client = await connectAs(token);
  return { user, token, client };
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

export function firstText(result: ToolResult): string {
  const block = (result.content as Array<{ type: string; text?: string }>)[0];
  return block?.type === "text" ? (block.text ?? "") : "";
}

export function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split(".")[1] ?? "";
  return JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
}
