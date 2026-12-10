// Test helpers for the Neon database: run SQL as the test branch's owner, and
// give a signed-in test user's company a copy of the demo sales data.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { expect } from "vitest";
import { seedCompany } from "../db/seed.ts";
import type { Queryable } from "../scripts/migrate-core.ts";
import { connectAs, getAccessToken, signUp, type TestUser } from "./helpers";

/** Opens a connection as the test database's owner (it can write), runs `work`, and closes it. */
export async function withOwnerDb<T>(work: (db: Queryable & Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client as Queryable & Client);
  } finally {
    await client.end();
  }
}

/** A new user whose personal company has the demo sales data, with an MCP client. */
export async function newSeededUser(label = "seeded"): Promise<{ user: TestUser; client: Awaited<ReturnType<typeof connectAs>> }> {
  const user = await signUp(label);
  const seeded = await withOwnerDb((db) => seedCompany(db, user.personalOrgId));
  expect(seeded).toMatchObject({ ok: true });
  const client = await connectAs(await getAccessToken(user));
  return { user, client };
}
