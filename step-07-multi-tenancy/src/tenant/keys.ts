// Tenant-scoped names for everything the server stores or sends (book lesson 18.12).
//
// Row-level security protects rows in Neon. It does nothing for a KV key, a
// Durable Object name, a cache entry or a queue message. Those must carry the
// company in their name, or two companies can end up sharing one entry. So every
// name is built here, from the verified tenant context, and never from tool input:
// - tenantKey(ctx, ...parts)  KV keys and cache entries:  org:<orgId>:<part>:<part>
// - tenantObjectName(ctx)     Durable Object names:        org:<orgId>:user:<userId>
// - toEnvelope(ctx)           the company and user carried by every queue message,
//                             Workflow run, task and event (steps 12 to 15), and
//                             re-checked by whatever handles it.
import { z } from "zod";

/** The parts of the tenant context these helpers need. */
export interface TenantRef {
  readonly orgId: string;
  readonly userId: string;
}

/** Better Auth's IDs, plus the seed scripts' "demo". No ":" so a name can't be forged by splicing. */
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A key part: no ":" (the separator), no whitespace or control characters, not empty. */
const PART = /^[A-Za-z0-9_.@-]{1,200}$/;

export class TenantNameError extends Error {
  override readonly name = "TenantNameError";
}

function checkId(value: string, what: string): string {
  // Fail closed: a missing or odd company would build a name every tenant shares.
  if (!ID.test(value)) throw new TenantNameError(`${what} is missing or not a valid ID.`);
  return value;
}

/**
 * A KV key (or cache key) that starts with the company: tenantKey(ctx, "settings")
 * is "org:<orgId>:settings". Each part must be a plain word, so a value such as
 * "x:org:other" can't make a key that looks like another company's.
 */
export function tenantKey(ctx: Pick<TenantRef, "orgId">, ...parts: string[]): string {
  const orgId = checkId(ctx.orgId, "The company");
  if (parts.length === 0) throw new TenantNameError("A tenant key needs at least one part after the company.");
  for (const part of parts) {
    if (!PART.test(part)) throw new TenantNameError(`"${part}" can't be part of a key: use letters, digits, ".", "_", "-" or "@".`);
  }
  return ["org", orgId, ...parts].join(":");
}

/**
 * A Durable Object name (used from step 11). "user" (the default) gives one
 * object per person per company, org:<orgId>:user:<userId>; "company" gives one
 * object for the whole company, org:<orgId>. The same person in two companies
 * gets two different objects.
 */
export function tenantObjectName(ctx: TenantRef, scope: "user" | "company" = "user"): string {
  const orgId = checkId(ctx.orgId, "The company");
  if (scope === "company") return `org:${orgId}`;
  return `org:${orgId}:user:${checkId(ctx.userId, "The user")}`;
}

/**
 * What every piece of background work carries: the company, the user it acts
 * for and the request that started it. The handler re-checks the user's
 * membership and role before each consequential action, because rights can
 * change between the request and the work (book lesson 18.14).
 */
export const TenantEnvelope = z.object({
  orgId: z.string().regex(ID, "orgId must be a valid company ID"),
  userId: z.string().regex(ID, "userId must be a valid user ID"),
  requestId: z.string().min(1).max(128),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

/** The envelope for work started by this request. */
export function toEnvelope(ctx: TenantRef & { readonly requestId: string }): TenantEnvelope {
  return TenantEnvelope.parse({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });
}

/** Reads an envelope from a message body, or throws: a message without a valid envelope is never handled. */
export function parseEnvelope(value: unknown): TenantEnvelope {
  return TenantEnvelope.parse(value);
}
