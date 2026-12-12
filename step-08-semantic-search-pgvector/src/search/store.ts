// Storing a policy document and its passages for one company.
//
// Runs inside a transaction that already has the company set (forTenant in the
// Worker, or the embed script's own transaction), so row-level security checks
// every row it writes: a row for any other company is refused by WITH CHECK.
// The company comes from db.orgId, never from the document.
//
// Replacing a document is one transaction: bump the version (or create it),
// delete its old passages, insert the new ones. A reader sees the old version or
// the new one, never half of each.
//
// Node can load this file (scripts/embed.ts): its only run-time import is a
// sibling that imports nothing, and type-only imports are erased.
import type { TenantDb } from "../db/tenant";
// ".ts" on purpose: Node runs this file too (scripts/embed.ts), and Node needs the extension.
import { EMBEDDING_DIMENSIONS, toPgVector } from "./embedding.ts";
import type { ParsedPolicy } from "./passages.ts";

export interface StoredPolicy {
  documentId: string;
  title: string;
  version: number;
  passages: number;
}

/** A document_id the 0011 CHECK accepts: lower case letters, digits and dashes. */
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Creates or replaces `documentId` for db.orgId with `policy`'s rules and their
 * embeddings (one per rule, same order). `updatedBy` is a user ID or "embed-script".
 */
export async function replacePolicyDocument(
  db: Pick<TenantDb, "orgId" | "query">,
  documentId: string,
  policy: ParsedPolicy,
  embeddings: number[][],
  updatedBy: string,
): Promise<StoredPolicy> {
  if (!DOCUMENT_ID.test(documentId)) throw new Error(`"${documentId}" isn't a valid document ID (lower case letters, digits and dashes).`);
  if (embeddings.length !== policy.rules.length || embeddings.some((v) => v.length !== EMBEDDING_DIMENSIONS)) {
    throw new Error("Each rule needs exactly one 1,024-number embedding.");
  }

  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING version`,
    [db.orgId, documentId, policy.title, updatedBy],
  );
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [db.orgId, documentId]);
  // One statement for all rules: parallel arrays, unnested row by row.
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, r.line, r.content, r.embedding::vector
     FROM unnest($3::int[], $4::text[], $5::text[]) AS r (line, content, embedding)`,
    [db.orgId, documentId, policy.rules.map((r) => r.line), policy.rules.map((r) => r.content), embeddings.map(toPgVector)],
  );
  return { documentId, title: policy.title, version: rows[0]!.version, passages: policy.rules.length };
}
