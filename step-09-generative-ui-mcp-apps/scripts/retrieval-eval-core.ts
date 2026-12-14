// The retrieval eval's rules (step 08, book lesson 19.16), shared by
// scripts/eval-retrieval.ts (Node, npm run eval:retrieval) and
// test/search/retrieval-eval.test.ts (the Workers runtime, in npm test and CI).
//
// For each question in evals/retrieval.json it ranks that company's passages by
// cosine similarity, exactly as search_sales_policy does in pgvector
// (1 - (embedding <=> question)), applies the same threshold and the same
// decision (decidePolicyAnswer), and scores two numbers:
// - found in the top three: for a question the policies answer, the expected
//   (document, line) is among the passages returned;
// - correct abstentions: for a question they don't answer, the search abstains.
// A question the policies answer that abstains anyway counts as a miss, so a
// threshold set too high shows up in the first number.
//
// The ranking runs in memory over the sample policies, so the eval needs no
// database: the SQL itself is tested in test/search/*.test.ts against Neon.
// Imports use .ts extensions so Node can run this file directly.
import { splitPolicy } from "../src/search/passages.ts";
import { cosineSimilarity, decidePolicyAnswer, round3, type PassageMatch } from "../src/search/retrieval.ts";
import type { Embedder } from "../src/search/embedding.ts";

export type Expectation = { document: string; line: number } | "abstain";

export interface EvalQuestion {
  id: string;
  company: string;
  question: string;
  expect: Expectation;
}

export interface EvalMinimums {
  /** Of the questions the policies answer, how many must find the expected passage in the top three. */
  foundInTop3: number;
  /** Of the questions they don't answer, how many must abstain. */
  abstentions: number;
}

export interface EvalFile {
  questions: EvalQuestion[];
  /** Per embedder: the numbers CI won't let drop. */
  minimums: Record<string, EvalMinimums>;
}

export interface QuestionResult {
  id: string;
  company: string;
  question: string;
  expect: Expectation;
  ok: boolean;
  abstained: boolean;
  returned: Array<{ document: string; line: number; similarity: number }>;
  bestSimilarity: number | null;
}

export interface EvalReport {
  threshold: number;
  answerable: number;
  foundInTop3: number;
  offTopic: number;
  abstentions: number;
  results: QuestionResult[];
}

/** Checks the question file's shape, so a typo fails loudly rather than scoring zero. */
export function parseEvalFile(raw: unknown, companies: string[]): EvalFile {
  const file = raw as EvalFile;
  if (!file || !Array.isArray(file.questions) || typeof file.minimums !== "object") throw new Error("evals/retrieval.json needs questions and minimums.");
  const ids = new Set<string>();
  for (const q of file.questions) {
    if (!q.id || ids.has(q.id)) throw new Error(`Question id "${q.id}" is missing or repeated.`);
    ids.add(q.id);
    if (!companies.includes(q.company)) throw new Error(`Question ${q.id}: no policy set called "${q.company}".`);
    if (typeof q.question !== "string" || q.question.trim().length < 3) throw new Error(`Question ${q.id} has no question text.`);
    const e = q.expect;
    if (e !== "abstain" && !(e && typeof e.document === "string" && Number.isInteger(e.line))) {
      throw new Error(`Question ${q.id}: expect must be "abstain" or { document, line }.`);
    }
  }
  return file;
}

export interface Passage {
  company: string;
  document: string;
  title: string;
  line: number;
  content: string;
  vector: number[];
}

/** Splits every policy file (keyed "<company>/<document>") and embeds each rule, as npm run embed does. */
export async function embedPolicies(files: Record<string, string>, embed: Embedder): Promise<Passage[]> {
  const rows: Omit<Passage, "vector">[] = [];
  for (const [key, text] of Object.entries(files)) {
    const [company, document] = key.split("/") as [string, string];
    const policy = splitPolicy(text);
    for (const rule of policy.rules) rows.push({ company, document, title: policy.title, line: rule.line, content: rule.content });
  }
  // Checks every expected citation exists before any question is scored.
  const vectors = await embed(rows.map((r) => r.content));
  return rows.map((r, i) => ({ ...r, vector: vectors[i]! }));
}

/** Every expected (document, line) must exist in that company's policies: a stale question set fails here. */
export function checkCitationsExist(file: EvalFile, passages: Passage[]): void {
  for (const q of file.questions) {
    if (q.expect === "abstain") continue;
    const { document, line } = q.expect;
    if (!passages.some((p) => p.company === q.company && p.document === document && p.line === line)) {
      throw new Error(`Question ${q.id} expects (${document}, line ${line}) in ${q.company}, which has no such rule. Update the question set with the policies.`);
    }
  }
}

/** Ranks one company's passages for a question vector, best first, as the SQL does (ties by document, then line). */
export function rank(passages: Passage[], company: string, question: number[], limit: number): PassageMatch[] {
  return passages
    .filter((p) => p.company === company)
    .map((p) => ({ documentId: p.document, title: p.title, line: p.line, content: p.content, similarity: round3(cosineSimilarity(p.vector, question)) }))
    .sort((a, b) => b.similarity - a.similarity || a.documentId.localeCompare(b.documentId) || a.line - b.line)
    .slice(0, limit);
}

/** Embeds every question once; scoring several thresholds then reuses the vectors. */
export async function embedQuestions(file: EvalFile, embed: Embedder): Promise<number[][]> {
  return embed(file.questions.map((q) => q.question));
}

export function score(file: EvalFile, passages: Passage[], questionVectors: number[][], threshold: number): EvalReport {
  const results = file.questions.map((q, i): QuestionResult => {
    const answer = decidePolicyAnswer(rank(passages, q.company, questionVectors[i]!, 10), threshold);
    const returned = answer.passages.map((p) => ({ document: p.documentId, line: p.line, similarity: p.similarity }));
    const e = q.expect;
    const ok = e === "abstain" ? answer.abstained : returned.some((r) => r.document === e.document && r.line === e.line);
    return {
      id: q.id,
      company: q.company,
      question: q.question,
      expect: e,
      ok,
      abstained: answer.abstained,
      returned,
      bestSimilarity: answer.abstained ? answer.bestSimilarity : (returned[0]?.similarity ?? null),
    };
  });
  const answerable = results.filter((r) => r.expect !== "abstain");
  const offTopic = results.filter((r) => r.expect === "abstain");
  return {
    threshold,
    answerable: answerable.length,
    foundInTop3: answerable.filter((r) => r.ok).length,
    offTopic: offTopic.length,
    abstentions: offTopic.filter((r) => r.ok).length,
    results,
  };
}

/** The reasons a report falls short of the minimums, or none. */
export function belowMinimums(report: EvalReport, minimums: EvalMinimums | undefined): string[] {
  if (!minimums) return ["No minimums are set for this embedder in evals/retrieval.json."];
  const problems: string[] = [];
  if (report.foundInTop3 < minimums.foundInTop3) problems.push(`found in the top three dropped to ${report.foundInTop3} (minimum ${minimums.foundInTop3})`);
  if (report.abstentions < minimums.abstentions) problems.push(`correct abstentions dropped to ${report.abstentions} (minimum ${minimums.abstentions})`);
  return problems;
}
