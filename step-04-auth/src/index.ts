// Step 04: Stockroom's notes server, now behind sign-in.
//
// This one Worker is two things:
// - an OAuth authorization server (Better Auth, data in D1), which signs users
//   in, records which company they connect as, and issues access tokens; and
// - the MCP server at /mcp, which accepts only those tokens and serves each
//   user their own notes inside their own company.
//
// Lifetimes (unchanged from step 01, with one addition):
// - `mcpHandler` is created once, when the Worker starts. It holds no request data.
// - The McpServer is built fresh by `createServer` for every request, for one
//   caller's identity, so no request can see another's state or identity.
// - The Better Auth instance is also created per request, and its start-up work
//   is awaited inside that request (see fetch below). On Workers a request can't
//   wait on I/O that another request started: a shared, half-started instance
//   makes the next request hang. Per request, its caches are short-lived too.
// Notes live in KV and auth data in D1, never in this module's memory.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { createInsufficientScopeError } from "@better-auth/core/oauth2";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { AUTH_BASE_PATH, createAuth, mcpResourceUrl, type Auth } from "./auth/auth";
import { checkAccess } from "./auth/guard";
import { type Identity, resolveIdentity } from "./auth/identity";
import { handlePages } from "./auth/pages";
import { APP_SCOPES, RESOURCE_ACCESS, TOOL_ACCESS } from "./auth/permissions";
import { registerMemberTools } from "./members/tools";
import { registerNotePrompts } from "./notes/prompts";
import { registerNoteResources } from "./notes/resources";
import { noteUri } from "./notes/schemas";
import { registerNoteTools } from "./notes/tools";

const SERVER_NAME = "learn-mcp-step-04";
const SERVER_VERSION = "0.4.0";

// Called once per request by the handler, with the identity that the /mcp
// route below verified and attached as authInfo.extra.identity.
function createServer(authInfo: AuthInfo | undefined): McpServer {
  const identity = authInfo?.extra?.identity as Identity | undefined;
  // Unreachable through fetch(): /mcp always verifies first. Refuse rather than
  // build a server with no owner.
  if (!identity) throw new Error("No verified identity for this request.");

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { resources: { subscribe: true, listChanged: true } } },
  );
  registerNoteTools(server, env.NOTES, identity, { onNotesChanged: notifyNotesChanged });
  registerNoteResources(server, env.NOTES, identity);
  registerNotePrompts(server);
  registerMemberTools(server, env.AUTH_DB, identity);
  return server;
}

const mcpHandler = createMcpHandler((ctx) => createServer(ctx.authInfo), { route: "/mcp" });

// Tell listening clients that the note list changed. The notice carries no note
// data, only "the list changed", so a listener in another company learns nothing
// but that something happened; when it re-lists, it sees only its own notes.
function notifyNotesChanged(change: { kind: "created" | "deleted"; id: string }): void {
  mcpHandler.notify.resourcesChanged();
  if (change.kind === "deleted") mcpHandler.notify.resourceUpdated(noteUri(change.id));
}

// --- /mcp: verify the token, resolve the identity, check the scope, then serve ---

/**
 * The scope this JSON-RPC request needs, if any. Checked before the server is
 * built, so a missing scope gets a proper 403 insufficient_scope challenge that
 * tells the client which scope to ask for (step-up authorization). Each handler
 * checks again, together with the role.
 */
function requiredScope(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { method, params } = body as { method?: unknown; params?: { name?: unknown; ref?: { type?: unknown } } };
  if (method === "tools/call" && typeof params?.name === "string") {
    return TOOL_ACCESS[params.name]?.scope ?? null;
  }
  if (method === "resources/list" || method === "resources/read" || method === "resources/templates/list") {
    return RESOURCE_ACCESS.scope;
  }
  if (method === "completion/complete" && params?.ref?.type === "ref/resource") return RESOURCE_ACCESS.scope;
  return null;
}

function jsonRpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

async function serveMcp(request: Request, claims: Record<string, unknown>): Promise<Response> {
  const result = await resolveIdentity(env.AUTH_DB, claims);
  if (!result.ok) {
    return result.reason === "not_a_member"
      ? jsonRpcError(403, "You are no longer a member of the company this connection was made for. Reconnect and choose a company.")
      : jsonRpcError(403, "This token doesn't name a company. Reconnect the server and choose a company when asked.");
  }
  const identity = result.identity;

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
    extra: { identity },
  };
  return mcpHandler.fetch(request, { authInfo, ...(parsedBody !== undefined && { parsedBody }) });
}

function handleMcp(request: Request, auth: Auth, ctx: ExecutionContext): Promise<Response> {
  // CORS preflight carries no token by design; the handler answers it itself.
  if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
  return requireMcpAuth(auth, serveMcp, {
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
