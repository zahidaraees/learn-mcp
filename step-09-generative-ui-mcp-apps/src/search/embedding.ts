// Embeddings: text in, 1,024 numbers out (book lesson 19.13, field guide F4).
//
// One model for everything: bge-m3 on Workers AI. A question and the passages it
// is compared with MUST come from the same model, because a vector only means
// something next to vectors from the same model (practice question 1). That is
// why there is one EMBEDDING_MODEL here, used by the Worker (search tools,
// add_policy_document) and by npm run embed alike.
//
// Two embedders share one shape (texts in, vectors out, same order):
// - workersAiEmbedder: the real model, through the Worker's AI binding;
// - testEmbedder: deterministic and offline, for unit tests and CI, so they need
//   no network, no Cloudflare login and no free-allowance budget. Its numbers
//   are NOT bge-m3's; it only keeps "shares words" close, which is enough to
//   test the plumbing. Measured retrieval uses the real model.
//
// Every result is checked: a vector of the wrong length or with a non-number in
// it fails loudly here, before it can reach the vector(1024) column or a search.
//
// This file imports nothing at run time, so scripts/embed.ts (Node) can use it too.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
/** bge-m3 returns 1,024 numbers per text. The vector(1024) columns in 0011 must match. */
export const EMBEDDING_DIMENSIONS = 1024;
/** Texts per request to Workers AI. Small batches keep each request well inside its limits. */
export const EMBED_BATCH_SIZE = 32;

/** Turns texts into vectors, one per text, in the same order. */
export type Embedder = (texts: string[]) => Promise<number[][]>;

export class EmbeddingError extends Error {}

/** Fails unless there is exactly one finite, 1,024-number vector per text. */
export function checkEmbeddings(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `Expected ${expectedCount} embedding(s), got ${Array.isArray(vectors) ? vectors.length : "no list"}.`,
    );
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `Embedding ${i} has ${Array.isArray(vector) ? vector.length : "no"} numbers; ${EMBEDDING_MODEL} gives ${EMBEDDING_DIMENSIONS}. ` +
          "Was a different model used?",
      );
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`Embedding ${i} contains something that isn't a finite number.`);
    }
  });
  return vectors as number[][];
}

/** Splits `texts` into batches, embeds each with `embedOne`, and checks the result. */
async function inBatches(texts: string[], embedBatch: (batch: string[]) => Promise<unknown>): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (texts.some((t) => t.trim() === "")) throw new EmbeddingError("Can't embed an empty text.");
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
    vectors.push(...checkEmbeddings(await embedBatch(batch), batch.length));
  }
  return vectors;
}

/** The smallest part of the AI binding this module uses, so tests can pass a fake. */
export interface EmbeddingAi {
  run(model: typeof EMBEDDING_MODEL, input: { text: string[] }): Promise<unknown>;
}

/** The real model, through the Worker's AI binding. */
export function workersAiEmbedder(ai: EmbeddingAi): Embedder {
  return (texts) =>
    inBatches(texts, async (batch) => {
      const output = (await ai.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown };
      return output?.data;
    });
}

/**
 * The real model from Node (npm run embed), through the Workers AI REST API.
 * Same model and same checks as workersAiEmbedder, so stored vectors match the
 * questions the Worker embeds later.
 */
export function workersAiRestEmbedder(accountId: string, apiToken: string): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  return (texts) =>
    inBatches(texts, async (batch) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] } | null;
      if (!response.ok || !body?.success) {
        // Only the status and Cloudflare's message: never the token.
        const message = body?.errors?.map((e) => e.message).join("; ") || response.statusText;
        throw new EmbeddingError(`Workers AI refused the request (HTTP ${response.status}): ${message}`);
      }
      return body.result?.data;
    });
}

/**
 * A deterministic stand-in for tests: each word (lower case, letters and digits)
 * adds 1 to one of the 1,024 positions, chosen by a hash of the word, and the
 * vector is scaled to length 1. Texts that share words point the same way, so
 * cosine distance behaves sensibly; the same text always gives the same vector.
 */
export function testEmbedder(): Embedder {
  return (texts) => inBatches(texts, async (batch) => batch.map(testVector));
}

function testVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) vector[fnv1a(word) % EMBEDDING_DIMENSIONS]! += 1;
  const length = Math.hypot(...vector);
  // A text with no words still gets a valid vector (pointing one fixed way).
  if (length === 0) vector[0] = 1;
  return length === 0 ? vector : vector.map((n) => n / length);
}

/** FNV-1a, a small, well-known string hash. Fine for spreading words over positions; not for security. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Which embedder EMBEDDER names: "test" only when it says so, the real model otherwise. */
export function embedderNameOf(env: { EMBEDDER?: string }): "workers-ai" | "test" {
  return env.EMBEDDER === "test" ? "test" : "workers-ai";
}

/** The embedder the Worker uses: the test one only when EMBEDDER says "test". */
export function embedderFor(env: { AI: EmbeddingAi; EMBEDDER?: string }): Embedder {
  return embedderNameOf(env) === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}

/** A vector as pgvector's text form, for a query parameter cast with ::vector. */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
