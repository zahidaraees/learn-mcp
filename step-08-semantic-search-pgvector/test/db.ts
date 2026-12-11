// Test helpers for the Neon database.
//
// Two ways in, on purpose:
// - withOwnerDb: the test branch's OWNER. On Neon it is in neon_superuser, which
//   has BYPASSRLS, so it sees every company's rows. Used to seed data, to plant
//   marker rows, and by the query check, which needs to look PAST the policies.
// - withAppDb: the connector role step06_app, exactly as the Worker reaches the
//   database through HYPERDRIVE: no BYPASSRLS, so the policies apply.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { expect } from "vitest";
import { seedCompany } from "../db/seed.ts";
import type { Queryable } from "../scripts/migrate-core.ts";
import { connectAs, getAccessToken, signUp, type TestUser } from "./helpers";

async function withClient<T>(connectionString: string, work: (db: Queryable & Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client as Queryable & Client);
  } finally {
    await client.end();
  }
}

/** Runs `work` on a connection as the test database's owner (bypasses row-level security on Neon). */
export function withOwnerDb<T>(work: (db: Queryable & Client) => Promise<T>): Promise<T> {
  return withClient(env.TEST_DATABASE_URL, work);
}

/** Runs `work` on a connection as step06_app, the role the Worker uses. Nothing is set: callers set the company. */
export function withAppDb<T>(work: (db: Queryable & Client) => Promise<T>): Promise<T> {
  return withClient(env.HYPERDRIVE.connectionString, work);
}

/** Step 07: the dedicated test database's OWNER (bypasses row-level security on Neon). */
export function withDedicatedOwnerDb<T>(work: (db: Queryable & Client) => Promise<T>): Promise<T> {
  return withClient(env.TEST_DEDICATED_DATABASE_URL, work);
}

/** Step 07: the dedicated test database as step06_app, exactly as the Worker reaches it through HYPERDRIVE_ENTERPRISE. */
export function withDedicatedAppDb<T>(work: (db: Queryable & Client) => Promise<T>): Promise<T> {
  return withClient(env.HYPERDRIVE_ENTERPRISE.connectionString, work);
}

/** Step 07: puts a company on a tier in the SHARED database's tenants table, as npm run db:tenant:set-tier does. */
export async function setTier(orgId: string, tier: "shared" | "dedicated", binding: string | null = null): Promise<void> {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
      [orgId, tier, binding],
    );
    await db.query("COMMIT");
  });
}

/** Step 07: a new user whose personal company is on the DEDICATED tier, with the demo data in the dedicated database only. */
export async function newDedicatedUser(label = "dedicated"): Promise<{ user: TestUser; client: Awaited<ReturnType<typeof connectAs>> }> {
  const user = await signUp(label);
  const seeded = await withDedicatedOwnerDb((db) => seedCompany(db, user.personalOrgId));
  expect(seeded).toMatchObject({ ok: true });
  await setTier(user.personalOrgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
  const client = await connectAs(await getAccessToken(user));
  return { user, client };
}

/** A new user whose personal company has the demo sales data, with an MCP client. */
export async function newSeededUser(label = "seeded"): Promise<{ user: TestUser; client: Awaited<ReturnType<typeof connectAs>> }> {
  const user = await signUp(label);
  const seeded = await withOwnerDb((db) => seedCompany(db, user.personalOrgId));
  expect(seeded).toMatchObject({ ok: true });
  const client = await connectAs(await getAccessToken(user));
  return { user, client };
}
