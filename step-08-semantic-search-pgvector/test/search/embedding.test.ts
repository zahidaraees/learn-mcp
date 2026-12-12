// The embedders: right length, same model everywhere, and loud failures (step 08).
// No network: the real model is replaced by a fake AI binding.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingError,
  checkEmbeddings,
  embedderFor,
  testEmbedder,
  toPgVector,
  workersAiEmbedder,
  type EmbeddingAi,
} from "../../src/search/embedding";

const cosineDistance = (a: number[], b: number[]) => {
  const dot = a.reduce((sum, x, i) => sum + x * b[i]!, 0);
  return 1 - dot / (Math.hypot(...a) * Math.hypot(...b));
};

/** A fake AI binding that records its calls and answers with vectors of `size` numbers. */
function fakeAi(size = EMBEDDING_DIMENSIONS) {
  const calls: { model: string; texts: string[] }[] = [];
  const ai: EmbeddingAi = {
    run: async (model, input) => {
      calls.push({ model, texts: input.text });
      return { data: input.text.map(() => new Array(size).fill(0.01)), shape: [input.text.length, size] };
    },
  };
  return { ai, calls };
}

describe("the test embedder", () => {
  it("gives 1,024 numbers per text, the same every time, scaled to length 1", async () => {
    const embed = testEmbedder();
    const [first] = await embed(["Discounts above 10 percent need approval."]);
    const [again] = await embed(["Discounts above 10 percent need approval."]);
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(again).toEqual(first);
    expect(Math.hypot(...first!)).toBeCloseTo(1, 10);
  });

  it("puts texts that share words closer than texts that don't", async () => {
    const [question, related, unrelated] = await testEmbedder()([
      "what discount can a new customer get",
      "A new customer may get at most 5 percent discount off their first order.",
      "Late payments are charged 2 percent each month.",
    ]);
    expect(cosineDistance(question!, related!)).toBeLessThan(cosineDistance(question!, unrelated!));
  });

  it("is what the tests' Worker uses (EMBEDDER=test), so no test calls Workers AI", () => {
    expect(env.EMBEDDER).toBe("test");
  });
});

describe("the Workers AI embedder", () => {
  it("asks for bge-m3 and returns one checked vector per text, in batches", async () => {
    const { ai, calls } = fakeAi();
    const texts = Array.from({ length: 40 }, (_, i) => `rule ${i}`);
    const vectors = await workersAiEmbedder(ai)(texts);
    expect(vectors).toHaveLength(40);
    expect(calls.every((c) => c.model === EMBEDDING_MODEL)).toBe(true);
    expect(calls.map((c) => c.texts.length)).toEqual([32, 8]);
  });

  it("fails loudly when the model returns the wrong number of dimensions (practice question 8)", async () => {
    const { ai } = fakeAi(768);
    await expect(workersAiEmbedder(ai)(["a rule"])).rejects.toThrow(/768 numbers; @cf\/baai\/bge-m3 gives 1024/);
  });

  it("fails when the model returns fewer vectors than texts, or none", async () => {
    const short: EmbeddingAi = { run: async () => ({ data: [new Array(EMBEDDING_DIMENSIONS).fill(0)] }) };
    await expect(workersAiEmbedder(short)(["one", "two"])).rejects.toBeInstanceOf(EmbeddingError);
    const empty: EmbeddingAi = { run: async () => ({}) };
    await expect(workersAiEmbedder(empty)(["one"])).rejects.toThrow(/Expected 1 embedding/);
  });

  it("refuses to embed an empty text", async () => {
    await expect(workersAiEmbedder(fakeAi().ai)(["  "])).rejects.toThrow(/empty text/);
  });

  it("is chosen unless EMBEDDER says test", async () => {
    const { ai, calls } = fakeAi();
    await embedderFor({ AI: ai, EMBEDDER: "workers-ai" })(["a rule"]);
    expect(calls).toHaveLength(1);
    await embedderFor({ AI: ai, EMBEDDER: "test" })(["a rule"]);
    expect(calls).toHaveLength(1);
  });
});

describe("checkEmbeddings and toPgVector", () => {
  it("rejects a vector with a non-number in it", () => {
    const bad = new Array(EMBEDDING_DIMENSIONS).fill(0);
    bad[5] = Number.NaN;
    expect(() => checkEmbeddings([bad], 1)).toThrow(/finite number/);
  });

  it("writes pgvector's text form", () => {
    expect(toPgVector([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});
