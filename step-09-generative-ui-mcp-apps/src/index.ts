// Step 09: Stockroom's sales assistant, backed by Neon Postgres.
//
// This one Worker is two things:
// - an OAuth authorization server (Better Auth, data in D1), which signs users
//   in, records which company they connect as, and issues access tokens; and
// - the MCP server at /mcp, which accepts only those tokens and answers
//   questions from the caller's company's sales data in Neon.
//
// Where data lives:
// - D1 holds sign-in data only (users, sessions, companies, members, OAuth apps).
// - Neon Postgres holds the business data: the normalized sales tables, company
//   settings, and the old spreadsheet in staging.flat_sales. The tools reach it
//   only through the tenant router (src/tenant/router.ts): shared-tier companies
//   through the HYPERDRIVE binding, a dedicated (enterprise) company through its
//   own Hyperdrive binding to its own Neon database. Either way forTenant
//   (src/db/tenant.ts) sets the caller's company for one transaction, so
//   row-level security filters every query to that company. The Worker holds
//   no connection string.
// - Workers KV (TENANT_KV) caches per-company settings under org:<orgId>:... keys.
// - Step 08: policy passages and product descriptions are embedded with bge-m3 on
//   Workers AI (the AI binding) and searched by meaning with pgvector, in the same
//   Neon tables under the same row-level security (src/search/).
// - Step 09: MCP Apps widgets (React, built by npm run build:widgets) served as
//   ui://stockroom/* resources: an orders table, a sales chart and an order form,
//   each opened by one tool (src/ui/).
//
// Multi-tenancy (step 07, see TENANCY.md): the tenant context { orgId, userId,
// role, tier } is resolved ONCE per request from the verified token, with
// membership and role re-read from D1 (src/tenant/context.ts), and handed to
// every handler. No tool takes a company or user ID.
// - Nothing is kept in this module's memory between requests.
//
// Lifetimes (unchanged from step 04):
// - `mcpHandler` is created once, when the Worker starts. It holds no request data.
// - The McpServer is built fresh by `createServer` for every request, for one
//   caller's identity, so no request can see another's state or identity.
// - The Better Auth instance is also created per request, and its start-up work
//   is awaited inside that request (see fetch below).
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { createInsufficientScopeError } from "@better-auth/core/oauth2";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { AUTH_BASE_PATH, createAuth, mcpResourceUrl, type Auth } from "./auth/auth";
import { checkAccess } from "./auth/guard";
import { handlePages } from "./auth/pages";
import { APP_SCOPES, TOOL_ACCESS } from "./auth/permissions";
import { registerCompanyTools } from "./company/tools";
import { registerMemberTools } from "./members/tools";
import { registerSalesTools } from "./sales/tools";
import { embedderFor, embedderNameOf } from "./search/embedding";
import { THRESHOLDS } from "./search/retrieval";
import { registerSearchTools } from "./search/tools";
import { resolveTenant, type Tenant } from "./tenant/context";
import { createTenantData } from "./tenant/router";
import { registerWidgetResources } from "./ui/resources";

const SERVER_NAME = "learn-mcp-step-09";
const SERVER_VERSION = "0.9.0";

// Called once per request by the handler, with the tenant context that the
// /mcp route below resolved and attached as authInfo.extra.tenant.
function createServer(authInfo: AuthInfo | undefined): McpServer {
  const tenant = authInfo?.extra?.tenant as Tenant | undefined;
  const auth = authInfo?.extra?.auth as Auth | undefined;
  // Unreachable through fetch(): /mcp always verifies first. Refuse rather than
  // build a server with no owner.
  if (!tenant || !auth) throw new Error("No verified tenant for this request.");

  // One router per request, for this company only: it picks the shared or the
  // dedicated database, and no tool below knows which.
  // (The cast: the router looks dedicated bindings up by the name in the tenants table.)
  const data = createTenantData(env as unknown as Record<string, unknown>, tenant.orgId);

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerSalesTools(server, data, tenant);
  registerMemberTools(server, { identity: tenant, db: env.AUTH_DB, auth, baseUrl: env.BETTER_AUTH_URL });
  registerCompanyTools(server, { tenant, data, authDb: env.AUTH_DB, kv: env.TENANT_KV });
  // Step 08: search by meaning. One embedder for questions and documents alike (the same
  // model as npm run embed), and the thresholds that go with it.
  registerSearchTools(server, { tenant, data, embed: embedderFor(env), thresholds: THRESHOLDS[embedderNameOf(env)] });
  // Step 09: the widgets (ui:// resources). The HTML carries no data, so it is the same for
  // every company; each company's data only arrives in that user's own tool results.
  registerWidgetResources(server);
  return server;
}

const mcpHandler = createMcpHandler((ctx) => createServer(ctx.authInfo), { route: "/mcp" });

// --- /mcp: verify the token, resolve the identity, check the scope, then serve ---

/**
 * The scope this JSON-RPC request needs, if any. Checked before the server is
 * built, so a missing scope gets a proper 403 insufficient_scope challenge that
 * tells the client which scope to ask for (step-up authorization). Each handler
 * checks again, together with the role.
 */
function requiredScope(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { method, params } = body as { method?: unknown; params?: { name?: unknown } };
  if (method === "tools/call" && typeof params?.name === "string") {
    return TOOL_ACCESS[params.name]?.scope ?? null;
  }
  return null;
}

function jsonRpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

async function serveMcp(request: Request, claims: Record<string, unknown>, auth: Auth): Promise<Response> {
  // The tenant context, once per request: company and user from the verified
  // token, membership and role re-read from D1 right now.
  const result = await resolveTenant(env.AUTH_DB, claims);
  if (!result.ok) {
    return result.reason === "not_a_member"
      ? jsonRpcError(403, "You are no longer a member of the company this connection was made for. Reconnect and choose a company.")
      : jsonRpcError(403, "This token doesn't name a company. Reconnect the server and choose a company when asked.");
  }
  const identity = result.tenant;

  let parsedBody: unknown;
  if (request.method === "POST") {
    parsedBody = await request.clone().json().catch(() => undefined);
    const scope = requiredScope(parsedBody);
    if (scope && !checkAccess(identity, { scope: scope as never, permission: null }, "This request").ok) {
      // requireMcpAuth turns this into a 403 with an insufficient_scope challenge.
      // (No quotes in the description: it goes into an HTTP header.)
      throw createInsufficientScopeError([scope], `This request needs the ${scope} scope. Reconnect and approve it.`);
    }
  }

  const authInfo: AuthInfo = {
    token: (request.headers.get("authorization") ?? "").replace(/^\S+\s+/, ""),
    clientId: identity.clientId || "unknown",
    scopes: [...identity.scopes],
    resource: new URL(mcpResourceUrl(env)),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    extra: { tenant: identity, auth },
  };
  return mcpHandler.fetch(request, { authInfo, ...(parsedBody !== undefined && { parsedBody }) });
}

function handleMcp(request: Request, auth: Auth, ctx: ExecutionContext): Promise<Response> {
  // CORS preflight carries no token by design; the handler answers it itself.
  if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
  return requireMcpAuth(auth, (req, claims) => serveMcp(req, claims, auth), {
    resource: mcpResourceUrl(env),
    // Sent in the 401 challenge, so the client asks for these scopes at sign-in.
    challengeScopes: APP_SCOPES,
  })(request);
}

// --- Discovery documents -----------------------------------------------------------

/** True for the paths where clients look for the authorization server's metadata. */
function isAuthServerMetadataPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === `/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`
  );
}

function isOpenIdConfigPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/openid-configuration" ||
    pathname === `/.well-known/openid-configuration${AUTH_BASE_PATH}` ||
    pathname === `${AUTH_BASE_PATH}/.well-known/openid-configuration`
  );
}

export default {
  async fetch(request, workerEnv, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    // A plain health check for the root, so a browser visit shows the server is up.
    if (pathname === "/") {
      return Response.json({ service: SERVER_NAME, status: "ok", mcpEndpoint: "/mcp", account: "/account" });
    }

    const auth = createAuth(workerEnv);
    // Finish Better Auth's start-up work inside this request. Some of it is
    // shared per database binding, and on Workers a request can't wait on I/O
    // that an earlier request began and never finished.
    await auth.$context;
    if (pathname === "/mcp") return handleMcp(request, auth, ctx);

    // RFC 9728 protected-resource metadata, served by the mcp() plugin.
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) return auth.handler(request);
    if (isAuthServerMetadataPath(pathname)) return oauthProviderAuthServerMetadata(auth)(request);
    if (isOpenIdConfigPath(pathname)) return oauthProviderOpenIdConfigMetadata(auth)(request);
    if (pathname === AUTH_BASE_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`)) return auth.handler(request);

    const page = await handlePages(request, auth, workerEnv);
    if (page) return page;

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
