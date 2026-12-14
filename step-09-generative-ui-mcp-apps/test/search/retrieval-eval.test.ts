// The retrieval question set, in CI (step 08, book lesson 19.16): the same eval as
// npm run eval:retrieval, with the offline test embedder, so a change to the
// splitter, the ranking or the threshold that makes retrieval worse fails npm test.
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { testEmbedder } from "../../src/search/embedding";
import { ABSTAIN_MESSAGE, decidePolicyAnswer, POLICY_TOP_K, THRESHOLDS, type PassageMatch } from "../../src/search/retrieval";
import {
  belowMinimums,
  checkCitationsExist,
  embedPolicies,
  embedQuestions,
  parseEvalFile,
  score,
} from "../../scripts/retrieval-eval-core";
import rawEvalFile from "../../evals/retrieval.json";

const raw = import.meta.glob("../../db/policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
// "../../db/policies/company-a/discounts.md" -> "company-a/discounts"
const files = Object.fromEntries(Object.entries(raw).map(([path, text]) => [path.split("/").slice(-2).join("/").replace(/\.md$/, ""), text]));
const companies = [...new Set(Object.keys(files).map((k) => k.split("/")[0]!))];

describe("the retrieval question set", () => {
  const evalFile = parseEvalFile(rawEvalFile, companies);

  it("has six questions per company: five the policies answer and one they don't", () => {
    for (const company of companies) {
      const mine = evalFile.questions.filter((q) => q.company === company);
      expect(mine, company).toHaveLength(6);
      expect(mine.filter((q) => q.expect === "abstain"), company).toHaveLength(1);
    }
  });

  it("stays at or above its minimums with the test embedder (what CI checks)", async () => {
    const embed = testEmbedder();
    const passages = await embedPolicies(files, embed);
    checkCitationsExist(evalFile, passages);
    const report = score(evalFile, passages, await embedQuestions(evalFile, embed), THRESHOLDS.test.policy);
    const misses = report.results.filter((r) => !r.ok).map((r) => r.id);
    expect(belowMinimums(report, evalFile.minimums.test), `misses: ${misses.join(", ")}`).toEqual([]);
  });

  it("fails when a question names a rule the policies don't have", async () => {
    const passages = await embedPolicies(files, testEmbedder());
    const stale = { ...evalFile, questions: [{ id: "x", company: "company-a", question: "anything at all", expect: { document: "discounts", line: 99 } }] };
    expect(() => checkCitationsExist(stale, passages)).toThrow(/no such rule/);
  });
});

describe("decidePolicyAnswer: cite or abstain", () => {
  const match = (line: number, similarity: number): PassageMatch => ({ documentId: "discounts", title: "Discounts", line, content: `rule ${line}`, similarity });

  it("keeps at most three passages at or above the threshold, best first", () => {
    const answer = decidePolicyAnswer([match(1, 0.9), match(2, 0.8), match(3, 0.7), match(4, 0.6)], 0.5);
    expect(answer.abstained).toBe(false);
    expect(answer.passages.map((p) => p.line)).toEqual([1, 2, 3]);
    expect(answer.passages).toHaveLength(POLICY_TOP_K);
    expect(answer.message).toContain("cite each one you use as (document, line)");
  });

  it("drops passages below the threshold, even if that leaves one", () => {
    expect(decidePolicyAnswer([match(1, 0.6), match(2, 0.49)], 0.5).passages.map((p) => p.line)).toEqual([1]);
  });

  it("abstains with no passages when even the best is below the threshold, and says why", () => {
    const answer = decidePolicyAnswer([match(1, 0.49), match(2, 0.3)], 0.5);
    expect(answer).toEqual({ abstained: true, passages: [], message: ABSTAIN_MESSAGE, bestSimilarity: 0.49 });
  });

  it("abstains when the company has no passages at all", () => {
    expect(decidePolicyAnswer([], 0.5)).toMatchObject({ abstained: true, passages: [], bestSimilarity: null });
  });
});
