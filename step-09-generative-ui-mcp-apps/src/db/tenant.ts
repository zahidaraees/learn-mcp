// The only module in the Worker that talks to Neon. Tools never import pg.
//
// forTenant(ctx, work) is the one way a tool reaches business data
// (book lessons 19.8 and 19.9). On every call it:
// 1. borrows a connection from Hyperdrive (the HYPERDRIVE binding), which keeps
//    a pool of warm connections to Neon so a tool call doesn't pay for a new
//    TLS connection each time (book lesson 19.17);
// 2. opens ONE transaction (READ ONLY unless the tool writes);
// 3. sets the company for that transaction only:
//      SELECT set_config('app.tenant_id', $1, true)
//    with the company from the VERIFIED token as a parameter. The `true` means
//    "local to this transaction": at COMMIT or ROLLBACK it is gone, so the next
//    request that borrows the same pooled connection starts with no company and
//    sees nothing until it sets its own. A session-level SET would survive and
//    leak into that next request (practice question 3);
// 4. runs the tool's queries, then commits, or rolls everything back on error;
// 5. closes the client, which hands the connection back to Hyperdrive's pool.
//
// Row-level security (db/migrations/0009) then filters every query to that
// company, as a second guard behind the org_id filter each query also has.
// Nothing is kept between requests (book lesson 17.4).
import { Client, types } from "pg";

/** One query's result: plain rows, and how many rows a write touched. */
export interface Rows<R> {
  rows: R[];
  rowCount: number;
}

/** What a tool's work gets inside forTenant: the company, and a query function bound to its transaction. */
export interface TenantDb {
  /** The company this transaction is for (also set as app.tenant_id). Use it as the org_id parameter. */
  readonly orgId: string;
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]): Promise<Rows<R>>;
}

/** Who the call is for, and how to reach the database. Built by the tool layer from the verified identity. */
export interface TenantContext {
  /** The Hyperdrive binding (env.HYPERDRIVE); only its connection string is used. */
  hyperdrive: Pick<Hyperdrive, "connectionString"> | undefined;
  /** The company from the verified access token. Never from a tool argument. */
  orgId: string;
}

export interface TenantOptions {
  /** "read" (the default) opens a READ ONLY transaction, so even a mistaken write is refused. */
  mode?: "read" | "write";
}

// Convert Postgres types into plain JSON-friendly values:
// - date stays text ("2025-03-14"), not a JavaScript Date in the Worker's time zone;
// - bigint (count(*), IDs) and numeric (money) become numbers. Our totals are far
//   below 2^53, so no precision is lost; money keeps its 2 decimals;
// - timestamptz becomes ISO 8601 text.
const OID = { int8: 20, numeric: 1700, date: 1082, timestamptz: 1184 } as const;
const toNumber = (value: string): number => Number(value);
const typeParsers = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === OID.int8 || oid === OID.numeric) return toNumber;
    if (oid === OID.date) return (value: string) => value;
    if (oid === OID.timestamptz) return (value: string) => new Date(value).toISOString();
    return types.getTypeParser(oid, format);
  },
};

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super("The HYPERDRIVE binding has no connection string. See cloudflare.config.ts and .env.example.");
  }
}

/** A company ID we will set: Better Auth organization IDs, plus the seed scripts' "demo". */
const ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Runs `work` in one transaction for one company, through Hyperdrive.
 * A query that takes longer than 5 seconds is cancelled, so one slow call can't
 * hold the Worker or the database.
 */
export async function forTenant<T>(
  ctx: TenantContext,
  work: (db: TenantDb) => Promise<T>,
  options: TenantOptions = {},
): Promise<T> {
  const connectionString = ctx.hyperdrive?.connectionString;
  if (!connectionString) throw new DatabaseNotConfiguredError();
  // Fail closed: never run a business query without a well-formed company.
  if (!ORG_ID.test(ctx.orgId)) throw new Error("forTenant was called without a valid company.");

  const client = new Client({ connectionString, types: typeParsers, connectionTimeoutMillis: 10_000 });
  // Without a listener, a connection dropped mid-request is an unhandled 'error'
  // event that crashes the request. With it, the query that was waiting fails
  // normally, so the tool can return a clear message. Only the code is logged.
  client.on("error", (error: Error & { code?: string }) =>
    console.error(JSON.stringify({ event: "db_connection_error", code: error.code ?? "unknown" })),
  );

  await client.connect();
  try {
    await client.query(options.mode === "write" ? "BEGIN" : "BEGIN READ ONLY");
    // SET LOCAL and set_config(..., true) both last only for this transaction.
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const result = await work({
      orgId: ctx.orgId,
      query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
        const { rows, rowCount } = await client.query<R>(text, values);
        return { rows, rowCount: rowCount ?? 0 };
      },
    });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
