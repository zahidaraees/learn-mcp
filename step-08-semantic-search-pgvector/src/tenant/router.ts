// The tenant router: the ONE place that turns a tenant context into a database
// connection (book lessons 19.7 and 19.11).
//
// Two isolation tiers (see TENANCY.md):
// - "shared": most companies. Their rows live in the shared Neon database,
//   reached through the HYPERDRIVE binding, and row-level security keeps them apart.
// - "dedicated": an enterprise company with its own Neon database, reached through
//   its own Hyperdrive binding (for example HYPERDRIVE_ENTERPRISE). The same
//   numbered migrations run there (npm run db:migrate:all), so the same tool SQL
//   works, and row-level security still applies inside it as a second guard.
//
// Which tier a company is on is recorded in the shared database's `tenants`
// table (migration 0010). A company with no row there is shared. The lookup
// itself runs through forTenant for that company, so row-level security lets it
// see its own row only.
//
// Tools never see any of this: they call data.run(work) and get a transaction
// for their company, on whichever database the company lives in.
//
// Fail closed: a dedicated company whose binding is missing or malformed gets an
// error, never a fallback to the shared database (its data isn't there, and a
// write would put it in the wrong place).
import { forTenant, type TenantDb, type TenantOptions } from "../db/tenant";

export type Tier = "shared" | "dedicated";

export interface TenantRoute {
  tier: Tier;
  /** The Hyperdrive binding this company's queries go through. */
  binding: string;
}

/** The binding every shared-tier company uses. */
export const SHARED_BINDING = "HYPERDRIVE";
/** Dedicated bindings must look like HYPERDRIVE_<NAME>, so a typo in the tenants table can't name any other binding. */
const DEDICATED_BINDING = /^HYPERDRIVE_[A-Z0-9_]{1,64}$/;

/** A row of the tenants table, as the router reads it. */
export interface TenantRow {
  tier: string;
  database_binding: string | null;
}

/** A company's database can't be reached as configured. Safe to show: names no data. */
export class TenantRouteError extends Error {
  override readonly name = "TenantRouteError";
}

type HyperdriveLike = Pick<Hyperdrive, "connectionString">;

function isHyperdrive(value: unknown): value is HyperdriveLike {
  return typeof value === "object" && value !== null && typeof (value as { connectionString?: unknown }).connectionString === "string";
}

/**
 * Pure: which route a tenants row means. No row is the shared tier. Exported
 * so the unit tests can check every case without a database.
 */
export function chooseRoute(row: TenantRow | undefined): TenantRoute {
  if (!row || row.tier === "shared") return { tier: "shared", binding: SHARED_BINDING };
  if (row.tier !== "dedicated") throw new TenantRouteError(`Unknown tier "${row.tier}" in the tenants table.`);
  const binding = row.database_binding ?? "";
  if (!DEDICATED_BINDING.test(binding) || binding === SHARED_BINDING) {
    throw new TenantRouteError("This company is on a dedicated database, but its binding name in the tenants table isn't valid.");
  }
  return { tier: "dedicated", binding };
}

/** Pure: the Hyperdrive binding for a route, from the Worker's bindings, or an error. */
export function bindingFor(route: TenantRoute, bindings: Record<string, unknown>): HyperdriveLike {
  const value = bindings[route.binding];
  if (!isHyperdrive(value)) {
    throw new TenantRouteError(
      route.tier === "shared"
        ? "The shared database binding (HYPERDRIVE) isn't configured."
        : `This company's dedicated database binding (${route.binding}) isn't configured on this Worker.`,
    );
  }
  return value;
}

/** What tools get: a way to run work for their company, wherever it lives. */
export interface TenantData {
  /** Runs `work` in one transaction for the caller's company, on the right database. */
  run<T>(work: (db: TenantDb) => Promise<T>, options?: TenantOptions): Promise<T>;
  /** The company's tier, looked up at most once per request. */
  route(): Promise<TenantRoute>;
}

/** The company's tenants row, read inside a transaction that already has the company set (RLS shows its own row only). */
async function lookupRoute(db: TenantDb): Promise<TenantRoute> {
  const { rows } = await db.query<{ tier: string; database_binding: string | null }>(
    "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
    [db.orgId],
  );
  return chooseRoute(rows[0]);
}

/**
 * Builds the router for ONE request and ONE company. The route is looked up on
 * first use and kept for the rest of the request (never across requests: a new
 * router is built for every request, so a tier change applies on the next call).
 *
 * Cost: on a request's first data access the lookup runs IN the same shared
 * transaction as the tool's work, so a shared-tier call (most companies) still
 * opens one connection, as in step 6. A dedicated company's call opens a second
 * one, to its own database.
 */
export function createTenantData(bindings: Record<string, unknown>, orgId: string): TenantData {
  let known: TenantRoute | undefined;
  const sharedBinding = (): HyperdriveLike | undefined => {
    const shared = bindings[SHARED_BINDING];
    return isHyperdrive(shared) ? shared : undefined;
  };

  const route = async (): Promise<TenantRoute> => {
    known ??= await forTenant({ hyperdrive: sharedBinding(), orgId }, lookupRoute);
    return known;
  };

  return {
    route,
    async run(work, options) {
      if (!known) {
        // First data access in this request: look the tier up, and if the company
        // is shared, do the work in the same transaction.
        const outcome = await forTenant(
          { hyperdrive: sharedBinding(), orgId },
          async (db) => {
            known = await lookupRoute(db);
            return known.tier === "shared" ? { done: true as const, value: await work(db) } : { done: false as const };
          },
          options,
        );
        if (outcome.done) return outcome.value;
      }
      return forTenant({ hyperdrive: bindingFor(known!, bindings), orgId }, work, options);
    },
  };
}
