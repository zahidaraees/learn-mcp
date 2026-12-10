Live MCP URL: https://learn-mcp-step-04.<your-subdomain>.workers.dev/mcp

> Replace this line after `npm run deploy`: Wrangler prints the real URL. It must match `BETTER_AUTH_URL` in `wrangler.jsonc` exactly (plus `/mcp`).

# Step 04 notes

The step 03 notes server, now behind sign-in. This one Worker is both an OAuth authorization server (Better Auth, with its data in D1) and the MCP server at `/mcp`. Every user belongs to a company (tenant) with a role, `member` or `admin`; a first sign-up creates a personal company where the user is the admin. Notes stay in Workers KV, under `org:<orgId>:user:<userId>:note:<noteId>`, so each user sees only their own notes in the company they connected as. A new admin-only tool, `list_company_members`, shows a role check at work.

## Files

- `src/index.ts`: routes `/mcp` (token check, then identity, then a scope check, then the MCP handler), the `.well-known` discovery documents, `/api/auth/*` (Better Auth) and the pages. `createServer(authInfo)` builds a fresh `McpServer` per request for one verified identity.
- `src/auth/auth.ts`: `createAuth(env)`, the Better Auth configuration (email and password, `jwt()`, `organization()`, `mcp()`, `cimd()`), the first-sign-up hook that creates a personal company, and the post-login step that asks which company to connect as.
- `src/auth/permissions.ts`: the roles (`member`, `admin`) built with Better Auth's access control, the OAuth scopes, and the table of what each tool and resource needs.
- `src/auth/identity.ts`: verified token → `{ userId, orgId, role, scopes }`. The role is read from D1 on every request.
- `src/auth/guard.ts`: the scope-and-role check every handler runs first.
- `src/auth/cimd-fetcher.ts`: our Workers transport for Client ID Metadata Documents (refuses redirects, passes 304).
- `src/auth/pages.ts`: `/sign-in`, `/choose-company`, `/consent` and `/account`, plus their small browser script.
- `src/members/tools.ts`: `list_company_members`.
- `src/notes/*`: the step 03 tools, resource and prompt, now scoped to the caller.
- `migrations/0001_better_auth.sql` (generated) and `migrations/0002_member_unique.sql` (one membership per person per company).
- `auth.cli.ts`: used only by `npm run auth:generate` to regenerate the schema.
- `.dev.vars.example`: the names of the local secrets, with placeholders.
- `test/`: `auth.test.ts` (discovery, 401, token checks, step-up), `isolation.test.ts` (per-user notes, roles, demotion and removal), `pages.test.ts`, `cimd-fetcher.test.ts`, plus the step 03 tests, now run as a signed-in user. `helpers.ts` runs the real OAuth flow to get tokens.

## How a connection works

1. Claude or ChatGPT calls `/mcp` with no token and gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="notes:read notes:write members:read"`.
2. It reads that document, then our authorization-server metadata at `/.well-known/oauth-authorization-server/api/auth`, which says `client_id_metadata_document_supported: true`.
3. It identifies itself: with a Client ID Metadata Document (its `client_id` is a URL; ChatGPT's is `https://chatgpt.com/oauth/client.json`), or by Dynamic Client Registration, which we keep only as the fallback the spec still allows.
4. The user signs in at `/sign-in`, chooses a company at `/choose-company`, and approves the scopes at `/consent`.
5. The app swaps the code for a JWT access token whose audience is exactly our `/mcp` URL and which carries `org_id`. Every MCP request sends it.

To see which registration method each app used, after connecting:

```
npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT clientId, name, clientDiscoveryId, createdAt FROM oauthClient"
```

A row with `clientDiscoveryId = 'cimd'` and a URL as `clientId` came in through CIMD; a random `clientId` came through Dynamic Client Registration.

> TODO (you): after connecting from each client, write here which method Claude used and which ChatGPT used.

## Scopes and roles

| Tool or primitive | Scope the app needs | Role permission |
| --- | --- | --- |
| `list_notes`, `get_note`, `note://{id}` | `notes:read` | `note:read` (member, admin) |
| `create_note` | `notes:write` | `note:create` (member, admin) |
| `delete_note` | `notes:write` | `note:delete` (member, admin) |
| `list_company_members` | `members:read` | `member:list` (admin only) |
| `summarize_notes` prompt | none | none |

A missing scope gets an HTTP `403` with an `insufficient_scope` challenge naming the scope, so the client can ask the user for it (step-up). A missing role permission gets a tool error that starts `403 Forbidden`, which the model can explain. The role is re-read from D1 on every request, so a demotion or removal on `/account` takes effect on the person's next call.

## Security review

- **Tokens:** `requireMcpAuth` checks signature (against our JWKS), issuer, audience (exactly our `/mcp` URL) and expiry, and requires `azp`. Tests cover a wrong audience, another issuer, an expired token and a tampered payload.
- **Company and user:** taken only from the verified token; no tool takes them as input. The role comes from D1, not the token.
- **Redirect URIs:** matched exactly by Better Auth; PKCE (S256) is required. Because a DCR app can call itself anything, the consent page also shows the host it will send you back to.
- **CIMD fetcher:** HTTPS only, GET or HEAD, no credentials in the URL, a 5 s limit, and it refuses 301, 302, 303, 307 and 308 while passing 304. Workers can't pin DNS like the Node transport does, but a Worker can't reach private or cloud-metadata addresses, and the plugin rejects private and IP-literal hosts before fetching.
- **Secrets:** `BETTER_AUTH_SECRET` is in `.dev.vars` (git-ignored) locally and a Wrangler secret when deployed; the Worker refuses to start with fewer than 32 characters.
- **CORS and CSRF:** `/mcp` uses bearer tokens, not cookies. Better Auth refuses cookie requests from origins other than our own; `/account/add-member` checks `Origin` too. The pages forbid framing and inline scripts (CSP).
- **Rate limits:** sign-up and sign-in are rate-limited per client IP (`cf-connecting-ip`), counted in D1 so every Worker copy shares the count.
- **Grant types:** only `authorization_code` and `refresh_token`; no machine tokens.
- **Known limits for this step:** email addresses aren't verified (there's no email sender), and sign-up reveals whether an email is taken. The resource list-changed notice is sent to every listener on the same Worker copy; it carries no data, and a re-list shows each caller only their own notes.

## Local testing

```
npm install
cp .dev.vars.example .dev.vars        # then put a real random secret in it
npm run db:migrate:local
npm run dev
npx @modelcontextprotocol/inspector   # connect to http://localhost:8787/mcp and use its OAuth flow
```

Test ChatGPT against the deployed URL: its CIMD fetch can get a bot-check page from `npm run dev`.

## Practice questions

Practice: Completed the 15 CCDV-F practice questions in `step-04-auth/README.md` covering OAuth 2.1, PKCE, Client ID Metadata Documents (CIMD), Dynamic Client Registration (DCR), token audience validation, and tenant/role-based authorization, and verified my answers against the answer key.


## Project defence

Milestone 1 (Steps 01–04) walkthrough video: [Recording link to be added after uploading walkthrough of `step-04-auth` OAuth flow, tenant isolation, and role checks]


## Reflection

- What I learned: How to secure a remote MCP server with Better Auth and Cloudflare D1 using OAuth 2.1, enforce per-tool scopes and company roles (admin vs. member), and isolate tenant data in Workers KV.
- What was hard and how I got past it: Managing per-request Better Auth initialization on Cloudflare Workers, setting up remote D1 migrations and `BETTER_AUTH_SECRET`, and completing the OAuth sign-in and consent flow across both Claude and ChatGPT, which I resolved by following the exact `/mcp` endpoint URL and testing with a shared user account across both clients.
- What I will learn next on my own: How to connect the MCP server to a relational Postgres database (Neon), design a 3NF schema, and enforce database-level Row-Level Security (RLS) for multi-tenant business data.
