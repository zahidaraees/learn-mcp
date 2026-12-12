// Storing a policy document as the Worker would: as step06_app, with the company
// set for the transaction, under forced row-level security (step 08).
import { describe, expect, it } from "vitest";
import { testEmbedder } from "../../src/search/embedding";
import { splitPolicy } from "../../src/search/passages";
import { replacePolicyDocument } from "../../src/search/store";
import { withAppDb } from "../db";

/** Runs `work` as step06_app for `orgId` in a transaction that is always rolled back. */
function asCompany<T>(orgId: string, work: (db: { orgId: string; query: <R extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: R[]; rowCount: number }> }) => Promise<T>): Promise<T> {
  return withAppDb(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await work({
        orgId,
        query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
          const { rows, rowCount } = await client.query<R>(text, values);
          return { rows, rowCount: rowCount ?? 0 };
        },
      });
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

describe("replacePolicyDocument", () => {
  const v1 = splitPolicy("# Discounts\n1. Up to 10 percent without approval.\n2. Above 10 percent needs the manager.\n3. Never above 20 percent.");
  const v2 = splitPolicy("# Discounts\n1. Up to 12 percent without approval.\n2. Never above 20 percent.");

  it("stores one passage per rule, then replaces them all and bumps the version", async () => {
    const embed = testEmbedder();
    const result = await asCompany("store-test-a", async (db) => {
      const first = await replacePolicyDocument(db, "discounts", v1, await embed(v1.rules.map((r) => r.content)), "test-user");
      const second = await replacePolicyDocument(db, "discounts", v2, await embed(v2.rules.map((r) => r.content)), "test-user");
      const { rows } = await db.query<{ line: number; content: string; dims: number }>(
        "SELECT line, content, vector_dims(embedding) AS dims FROM policy_passages WHERE document_id = 'discounts' ORDER BY line",
      );
      return { first, second, rows };
    });
    expect(result.first).toEqual({ documentId: "discounts", title: "Discounts", version: 1, passages: 3 });
    expect(result.second).toEqual({ documentId: "discounts", title: "Discounts", version: 2, passages: 2 });
    expect(result.rows).toEqual([
      { line: 1, content: "Up to 12 percent without approval.", dims: 1024 },
      { line: 2, content: "Never above 20 percent.", dims: 1024 },
    ]);
  });

  it("can't write another company's document: the company comes from the transaction, and WITH CHECK refuses the rest", async () => {
    const embed = testEmbedder();
    const vectors = await embed(v1.rules.map((r) => r.content));
    // The helper writes db.orgId. Lying about it (a company other than the one set) is refused by the policy.
    const outcome = await asCompany("store-test-a", (db) =>
      replacePolicyDocument({ ...db, orgId: "store-test-b" }, "discounts", v1, vectors, "test-user").then(
        () => "written",
        (error: { code?: string }) => error.code,
      ),
    );
    expect(outcome).toBe("42501"); // insufficient_privilege: new row violates row-level security policy
  });

  it("refuses a bad document ID or a missing embedding before touching the database", async () => {
    await expect(asCompany("store-test-a", (db) => replacePolicyDocument(db, "Bad ID!", v1, [], "test-user"))).rejects.toThrow(/valid document ID/);
    await expect(asCompany("store-test-a", (db) => replacePolicyDocument(db, "discounts", v1, [], "test-user"))).rejects.toThrow(/exactly one/);
  });
});
