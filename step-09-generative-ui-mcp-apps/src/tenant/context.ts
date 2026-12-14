// The tenant context: who this request is for, resolved ONCE per request.
//
// Book lessons 18.10 and 18.14. Every MCP request runs through resolveTenant
// before any tool, resource or prompt handler is built:
// - the company (orgId) and user (userId) come only from the VERIFIED access
//   token, which requireMcpAuth has already checked (signature, issuer,
//   audience, expiry). The user chose the company when they connected, and a
//   token speaks for that one company for its whole life;
// - membership and role are read from D1 on EVERY request (resolveIdentity),
//   so a removed member or a demoted admin loses access on their next call,
//   not when their token runs out;
// - the isolation tier (shared or dedicated) is decided by the tenant router
//   (router.ts) the first time the request touches business data, and then
//   kept for the rest of the request. It isn't read for calls that never touch
//   Neon (tools/list, list_my_companies), so those work even if Neon is down.
//
// No tool, resource or prompt ever takes a company or user ID as input.
import { randomUUID } from "node:crypto";
import { resolveIdentity, type Identity, type IdentityResult } from "../auth/identity";

/** The tenant context every handler receives. Built only by resolveTenant. */
export interface Tenant extends Identity {
  /** A fresh ID for this request, for logs and for the envelope of any background work it starts. */
  readonly requestId: string;
}

export type TenantResult = { ok: true; tenant: Tenant } | Extract<IdentityResult, { ok: false }>;

/**
 * Resolves the tenant context from a verified token's claims. Returns a
 * refusal reason instead of throwing, so /mcp can answer with a clear 403.
 */
export async function resolveTenant(db: D1Database, claims: Record<string, unknown>): Promise<TenantResult> {
  const result = await resolveIdentity(db, claims);
  if (!result.ok) return result;
  return { ok: true, tenant: { ...result.identity, requestId: randomUUID() } };
}
