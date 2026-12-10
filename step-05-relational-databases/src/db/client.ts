// The only module in the Worker that talks to Neon. Tools never import pg.
//
// Each tool call opens one connection, runs its fixed queries inside a
// READ ONLY transaction, and closes the connection before returning. Nothing is
// kept between requests (book lesson 17.4): a Worker may serve the next request
// from a different place, and a connection left open would leak. Step 6 puts
// Hyperdrive in front of this, which pools connections for us.
//
// Three layers keep these tools read-only:
// 1. The SQL is fixed in this project and takes the company as a parameter.
// 2. The transaction is READ ONLY, so even a mistaken INSERT would be refused.
// 3. The deployed Worker connects as step05_reader, which has SELECT rights only.
import { Client, types } from "pg";

/** One query's result: plain rows. */
export interface Rows<R> {
  rows: R[];
}

/** What a tool gets inside a read-only transaction. */
export interface ReadOnlyDb {
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]): Promise<Rows<R>>;
}

// Convert Postgres types into plain JSON-friendly values:
// - date stays text ("2025-03-14"), not a JavaScript Date in the Worker's time zone;
// - bigint (count(*), IDs) and numeric (money) become numbers. Our totals are far
//   below 2^53, so no precision is lost; money keeps its 2 decimals.
const OID = { int8: 20, numeric: 1700, date: 1082 } as const;
const toNumber = (value: string): number => Number(value);
const typeParsers = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === OID.int8 || oid === OID.numeric) return toNumber;
    if (oid === OID.date) return (value: string) => value;
    return types.getTypeParser(oid, format);
  },
};

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super("DATABASE_URL is not set. Add it to .dev.vars for npm run dev, or run: npx wrangler secret put DATABASE_URL");
  }
}

/**
 * Runs `work` in a READ ONLY transaction on a new connection, then closes it.
 * A query that takes longer than 5 seconds is cancelled, so one slow call can't
 * hold the Worker or the database.
 */
export async function withReadOnly<T>(databaseUrl: string | undefined, work: (db: ReadOnlyDb) => Promise<T>): Promise<T> {
  if (!databaseUrl) throw new DatabaseNotConfiguredError();

  const client = new Client({ connectionString: databaseUrl, types: typeParsers, connectionTimeoutMillis: 10_000 });
  // Without a listener, a connection dropped mid-request is an unhandled 'error'
  // event that crashes the request. With it, the error is logged, and the query
  // that was waiting fails normally, so the tool can return a clear message.
  client.on("error", (error) => console.error(JSON.stringify({ event: "db_connection_error", error: error.message })));

  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    // SET LOCAL lasts only for this transaction.
    await client.query("SET LOCAL statement_timeout = '5s'");
    const result = await work({
      query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
        const { rows } = await client.query<R>(text, values);
        return { rows };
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
