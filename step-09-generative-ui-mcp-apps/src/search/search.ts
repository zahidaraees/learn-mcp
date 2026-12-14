// The search queries, for one company (step 08).
//
// Each runs inside the caller's tenant transaction (forTenant, through the tenant
// router), so row-level security filters every row. Each ALSO filters on org_id
// itself (WHERE ... org_id = $1, from db.orgId): test/query-check.test.ts runs
// these queries past the policies and fails if a company filter is missing.
// The company comes from db.orgId, set from the verified token, never from tool input.
//
// No vector index yet: at this size the planner scans, which is fast and exact
// (practice question 9). Step 08's last part checks with EXPLAIN.
import type { TenantDb } from "../db/tenant";
import { toPgVector } from "./embedding";
import { round3, type PassageMatch } from "./retrieval";

/** The passages nearest to `question`, best first, with their citation and similarity. */
export async function nearestPassages(db: TenantDb, question: number[], limit: number): Promise<PassageMatch[]> {
  const { rows } = await db.query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(
    `SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
     FROM policy_passages AS p
     JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
     LIMIT $3`,
    [db.orgId, toPgVector(question), limit],
  );
  return rows.map((r) => ({ documentId: r.document_id, title: r.title, line: r.line, content: r.content, similarity: round3(Number(r.similarity)) }));
}

export interface ProductMatch {
  productId: number;
  sku: string;
  name: string;
  category: string;
  listPrice: number;
  description: string;
  similarity: number;
}

/** The products whose descriptions are nearest to `query`, best first. Products not embedded yet are skipped. */
export async function nearestProducts(db: TenantDb, query: number[], limit: number): Promise<{ matches: ProductMatch[]; embedded: number }> {
  const { rows } = await db.query<{
    product_id: number;
    sku: string;
    name: string;
    category: string;
    list_price: number;
    description: string;
    similarity: number;
  }>(
    `SELECT p.product_id, p.sku, p.name, c.name AS category, p.list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector, p.product_id
     LIMIT $3`,
    [db.orgId, toPgVector(query), limit],
  );
  const counted = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL",
    [db.orgId],
  );
  return {
    matches: rows.map((r) => ({
      productId: Number(r.product_id),
      sku: r.sku,
      name: r.name,
      category: r.category,
      listPrice: Number(r.list_price),
      description: r.description,
      similarity: round3(Number(r.similarity)),
    })),
    embedded: counted.rows[0]?.n ?? 0,
  };
}
