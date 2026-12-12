// The rules of retrieval, in one place: how close is close enough, and what a
// search returns when nothing is (book lessons 19.14 and 19.15).
//
// Similarity here is 1 - cosine distance (pgvector's <=>): 1 means the same
// direction, 0 means unrelated. A search keeps only matches at or above the
// threshold. If even the best match is below it, the search ABSTAINS: it returns
// no passages and tells the model to say the policies don't cover the question,
// instead of offering the closest wrong rule as an answer (practice question 2).
//
// The thresholds depend on the embedder: bge-m3's numbers and the test embedder's
// are on different scales. They are tuned on the question set
// (npm run eval:retrieval -- --sweep), never by trying three questions by hand
// (practice question 13), and recorded in NOTES.md with the numbers they gave.
//
// This file imports nothing at run time, so the Worker, the eval script (Node)
// and the tests all use exactly the same rules.

export type EmbedderName = "workers-ai" | "test";

export interface Thresholds {
  /** search_sales_policy: below this similarity, a passage isn't an answer. */
  policy: number;
  /** find_products: below this similarity, a product isn't a match. */
  product: number;
}

export const THRESHOLDS: Record<EmbedderName, Thresholds> = {
  // bge-m3 on Workers AI, tuned on 2026-12-12 with
  // npm run eval:retrieval -- --embedder workers-ai --sweep: every answer is found
  // and both off-topic questions abstain from 0.45 to 0.60. Off-topic questions
  // scored at most 0.406 and the weakest right answer 0.618, so 0.5 sits near the
  // middle of that gap, with room on both sides. The product threshold has no
  // question set yet: 0.45 is a starting point, so check it in Claude and ChatGPT.
  "workers-ai": { policy: 0.5, product: 0.45 },
  // The offline test embedder counts shared words, so its scores run lower.
  // Tuned with npm run eval:retrieval -- --embedder test --sweep.
  test: { policy: 0.3, product: 0.3 },
};

/** How many passages search_sales_policy returns at most. */
export const POLICY_TOP_K = 3;
/** How many products find_products returns at most. */
export const PRODUCT_TOP_K = 5;

export interface PassageMatch {
  documentId: string;
  title: string;
  line: number;
  content: string;
  /** 1 - cosine distance, rounded to 3 decimals. */
  similarity: number;
}

export type PolicyAnswer =
  | { abstained: false; passages: PassageMatch[]; message: string }
  | { abstained: true; passages: []; message: string; bestSimilarity: number | null };

export const ABSTAIN_MESSAGE =
  "The company's policies don't cover this question. Tell the user plainly that the policies don't answer it and that they " +
  "should ask their manager; don't answer from general knowledge and don't offer the closest rule as if it applied.";

/** Keeps the matches at or above the threshold (best first), or abstains if there are none. */
export function decidePolicyAnswer(ranked: PassageMatch[], threshold: number): PolicyAnswer {
  const best = ranked[0]?.similarity ?? null;
  const kept = ranked.filter((m) => m.similarity >= threshold).slice(0, POLICY_TOP_K);
  if (kept.length === 0) return { abstained: true, passages: [], message: ABSTAIN_MESSAGE, bestSimilarity: best };
  return {
    abstained: false,
    passages: kept,
    message:
      "Answer only from these passages, and cite each one you use as (document, line), for example (discounts, line 2). " +
      "If they don't fully answer the question, say what they do and don't cover.",
  };
}

/** Cosine similarity of two vectors of the same length: what 1 - (a <=> b) gives in pgvector. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

export const round3 = (n: number): number => Math.round(n * 1000) / 1000;
