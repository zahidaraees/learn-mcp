// Turning a verified access token into an identity the tools can trust.
//
// The token has already been checked by requireMcpAuth (signature, issuer,
// audience, expiry) before anything here runs. From it we take only:
// - the user (`sub`),
// - the company the user chose when they connected (`org_id`, a claim our own
//   auth server added; see customAccessTokenClaims in auth.ts),
// - the scopes the user granted to this AI app.
// The role is NOT taken from the token. It is read from D1 on every request, so
// removing or demoting someone takes effect on their next call, not when their
// token expires. No tool argument ever supplies a user or company.
import { isRoleName, type RoleName } from "./permissions";

export interface Identity {
  userId: string;
  orgId: string;
  role: RoleName;
  scopes: ReadonlySet<string>;
  /** The AI app (OAuth client) that holds the token, for logs. */
  clientId: string;
}

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: "missing_claims" | "not_a_member" };

/**
 * The member's current role in a company, or null if they aren't a member.
 * Better Auth stores several roles as a comma-separated list; we only ever give
 * one, but if both appear, admin wins.
 */
export async function findRole(db: D1Database, userId: string, orgId: string): Promise<RoleName | null> {
  const row = await db
    .prepare('SELECT role FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  const names = row.role.split(",").map((r) => r.trim());
  if (names.includes("admin")) return "admin";
  const first = names.find(isRoleName);
  return first ?? null;
}

export async function resolveIdentity(db: D1Database, claims: Record<string, unknown>): Promise<IdentityResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
  const clientId = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "";
  if (!userId || !orgId) return { ok: false, reason: "missing_claims" };

  const role = await findRole(db, userId, orgId);
  if (!role) return { ok: false, reason: "not_a_member" };

  const scopes = new Set(typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : []);
  return { ok: true, identity: { userId, orgId, role, scopes, clientId } };
}
