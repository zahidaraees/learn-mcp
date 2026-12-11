// Better Auth: this Worker's own OAuth authorization server, with users,
// sessions, companies and registered AI apps kept in D1 (the AUTH_DB binding).
//
// When someone adds this server as a connector in Claude or ChatGPT:
// 1. The app calls /mcp without a token and gets a 401 that points at
//    /.well-known/oauth-protected-resource/mcp (served by mcp()).
// 2. It reads our authorization-server metadata and identifies itself with a
//    Client ID Metadata Document (cimd()), or, for older apps, registers with
//    Dynamic Client Registration.
// 3. The user signs in (/sign-in), picks the company they are connecting as
//    (/choose-company), and approves the scopes (/consent).
// 4. The app gets a signed JWT access token (jwt()) bound to our /mcp URL, with
//    the chosen company in an `org_id` claim, and sends it on every request.
import { APIError } from "better-auth/api";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { workersCimdFetcher } from "./cimd-fetcher";
import { findRole } from "./identity";
import { ac, APP_SCOPES, roles } from "./permissions";

/** The bindings and settings auth needs. */
export interface AuthEnv {
  AUTH_DB: D1Database;
  /** The Worker's public origin, such as https://learn-mcp-step-08.you.workers.dev (or http://localhost:8787 in dev). */
  BETTER_AUTH_URL: string;
  /** A long random value that signs cookies and the OAuth query. A secret: .dev.vars locally, a Worker secret (cf workers secrets update) when deployed. */
  BETTER_AUTH_SECRET: string;
}

/** Where Better Auth's own endpoints live, such as /api/auth/oauth2/token. */
export const AUTH_BASE_PATH = "/api/auth";

/** The pages this Worker serves for the sign-in flow (see pages.ts). */
export const PAGES = {
  signIn: "/sign-in",
  chooseCompany: "/choose-company",
  consent: "/consent",
  account: "/account",
  acceptInvitation: "/accept-invitation",
} as const;

/** The MCP endpoint's canonical URL: every access token's audience must be exactly this. */
export function mcpResourceUrl(env: Pick<AuthEnv, "BETTER_AUTH_URL">): string {
  return `${trimSlash(env.BETTER_AUTH_URL)}/mcp`;
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * Builds the auth server. `database` is only overridden by auth.cli.ts, which
 * gives the schema generator a throwaway SQLite database so the generated
 * tables match exactly the plugins configured here.
 */
export function createAuth(env: AuthEnv, database: BetterAuthOptions["database"] = env.AUTH_DB) {
  const baseURL = trimSlash(env.BETTER_AUTH_URL);
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    // Fail loudly rather than run with a weak or missing secret.
    throw new Error("BETTER_AUTH_SECRET must be set to at least 32 random characters (see .dev.vars.example).");
  }

  return betterAuth({
    appName: "Stockroom",
    baseURL,
    basePath: AUTH_BASE_PATH,
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth talks to D1 directly through its built-in Kysely adapter.
    database,
    // Only our own pages may post to the auth endpoints with a session cookie.
    trustedOrigins: [baseURL],

    // Email and password sign-in. There is no email sender in this step, so
    // addresses are not verified: fine for the bootcamp, not for a real client.
    emailAndPassword: { enabled: true, minPasswordLength: 10, autoSignIn: true },

    // Required with the jwt() plugin when it is used for OAuth access tokens:
    // the plugin's own /token endpoint would hand out JWTs for browser sessions.
    disabledPaths: ["/token"],

    // Rate limits are counted in D1. The default in-memory counter would be
    // per Worker copy, and any copy may answer the next request.
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      // Cloudflare puts the caller's real IP in this header; rate limits key on it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // Every new user gets a personal company with themselves as its admin, so
    // there is always a company to connect as.
    databaseHooks: {
      user: {
        create: {
          after: async (user, ctx) => {
            if (!ctx) throw new Error("A user was created outside a request; cannot create their personal company.");
            const now = new Date();
            const org = await ctx.context.adapter.create<{ id: string }>({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                createdAt: now,
              },
            });
            await ctx.context.adapter.create({
              model: "member",
              data: { organizationId: org.id, userId: user.id, role: "admin", createdAt: now },
            });
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at /api/auth/jwks,
      // so /mcp can verify a token without a database round trip.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. creatorRole "admin" keeps the
      // roles to exactly member and admin.
      // requireEmailVerificationOnInvitation: an invitation can only be accepted
      // (here or at /accept-invitation) by a signed-in user whose email matches it
      // AND is verified. This server sends no email, so an address someone merely
      // typed at sign-up is not proof they own it (step 07, TENANCY.md).
      organization({ ac, roles, creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

      // The OAuth 2.1 authorization server for MCP. It is the OAuth provider, so
      // no separate oauthProvider() plugin is added.
      mcp({
        resource: mcpResourceUrl(env),
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,
        // openid/profile/email identify the user; offline_access allows a
        // refresh token; the rest are this server's own per-tool scopes.
        scopes: ["openid", "profile", "email", "offline_access", ...APP_SCOPES],
        // Dynamic Client Registration: deprecated in the 2026-07-28 spec but
        // still allowed, as a fallback for apps that don't use CIMD yet.
        // Unauthenticated registration is what public MCP clients need; such
        // clients get no secret and must use PKCE.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Only what a user-facing MCP app needs. client_credentials (machine
        // tokens with no person behind them) stays off.
        grantTypes: ["authorization_code", "refresh_token"],
        // Short-lived access tokens; the app refreshes them with offline_access.
        accessTokenExpiresIn: 60 * 60,

        // After signing in, the user picks which company this connection is for.
        postLogin: {
          page: PAGES.chooseCompany,
          // Always ask on a new connection. On the way back from the page
          // (isContinuation) only continue if the chosen company is really theirs.
          shouldRedirect: async ({ session, isContinuation }) => {
            if (!isContinuation) return true;
            const orgId = activeOrgOf(session);
            return !(orgId && (await findRole(env.AUTH_DB, session.userId, orgId)));
          },
          // Consent is stored per company, and the company becomes the token's
          // reference ID, which customAccessTokenClaims turns into `org_id`.
          consentReferenceId: async ({ session }) => {
            const orgId = activeOrgOf(session);
            if (!orgId || !(await findRole(env.AUTH_DB, session.userId, orgId))) {
              throw new APIError("FORBIDDEN", { message: "Choose a company you belong to before connecting." });
            }
            return orgId;
          },
        },
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the preferred way for an AI app to
      // identify itself in the 2026-07-28 spec. Its client_id is a URL to a
      // JSON document describing it, fetched through our Workers transport.
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: workersCimdFetcher,
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

function activeOrgOf(session: Record<string, unknown>): string | null {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : null;
}
