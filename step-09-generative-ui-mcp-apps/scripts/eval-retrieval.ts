// The retrieval eval (step 08): how well search_sales_policy finds the right rule.
//
//   npm run eval:retrieval                               test embedder, offline (what CI runs)
//   npm run eval:retrieval -- --sweep                    try thresholds from 0.05 to 0.95
//   npm run eval:retrieval -- --embedder workers-ai      bge-m3 on Workers AI (needs WORKERS_AI_* in .env.migrate)
//   npm run eval:retrieval -- --embedder workers-ai --sweep    tune the real threshold
//
// It prints found-in-the-top-three and correct abstentions, with every miss, and
// exits with an error if either is below the minimums in evals/retrieval.json for
// that embedder. Raise a minimum when retrieval gets better, so it can't quietly
// slip back. The rules are in scripts/retrieval-eval-core.ts.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { testEmbedder, workersAiRestEmbedder, type Embedder } from "../src/search/embedding.ts";
import { THRESHOLDS, type EmbedderName } from "../src/search/retrieval.ts";
import {
  belowMinimums,
  checkCitationsExist,
  embedPolicies,
  embedQuestions,
  parseEvalFile,
  score,
  type EvalReport,
} from "./retrieval-eval-core.ts";
import { loadMigrateEnv } from "./tenant-databases.ts";

const args = process.argv.slice(2);
const embedderArg = args.includes("--embedder") ? args[args.indexOf("--embedder") + 1] : "test";
if (embedderArg !== "test" && embedderArg !== "workers-ai") {
  console.error('--embedder must be "test" or "workers-ai".');
  process.exit(2);
}
const embedderName: EmbedderName = embedderArg;
const sweep = args.includes("--sweep");

const root = join(import.meta.dirname, "..");
const policiesDir = join(root, "db", "policies");
const files: Record<string, string> = {};
const companies = readdirSync(policiesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
for (const company of companies) {
  for (const f of readdirSync(join(policiesDir, company)).filter((n) => n.endsWith(".md"))) {
    files[`${company}/${basename(f, ".md")}`] = readFileSync(join(policiesDir, company, f), "utf8");
  }
}
const evalFile = parseEvalFile(JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")), companies);

let embed: Embedder;
if (embedderName === "test") {
  embed = testEmbedder();
} else {
  loadMigrateEnv();
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!accountId || !token) {
    console.error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.migrate (see migrate.env.example).");
    process.exit(2);
  }
  embed = workersAiRestEmbedder(accountId, token);
}

const passages = await embedPolicies(files, embed);
checkCitationsExist(evalFile, passages);
const questionVectors = await embedQuestions(evalFile, embed);

function show(report: EvalReport): void {
  console.log(
    `threshold ${report.threshold.toFixed(2)}: found in top 3 ${report.foundInTop3}/${report.answerable}, ` +
      `correct abstentions ${report.abstentions}/${report.offTopic}`,
  );
}

if (sweep) {
  console.log(`Sweep with the ${embedderName} embedder (current threshold ${THRESHOLDS[embedderName].policy}):`);
  for (let t = 0.05; t < 0.96; t += 0.05) show(score(evalFile, passages, questionVectors, Math.round(t * 100) / 100));
  console.log("Choose the threshold that keeps every answer found AND abstains where it should; set it in src/search/retrieval.ts.");
  process.exit(0);
}

const report = score(evalFile, passages, questionVectors, THRESHOLDS[embedderName].policy);
console.log(`Retrieval eval, ${embedderName} embedder, ${evalFile.questions.length} questions:`);
for (const r of report.results) {
  const want = r.expect === "abstain" ? "abstain" : `(${r.expect.document}, line ${r.expect.line})`;
  const got = r.abstained ? `abstained (best ${r.bestSimilarity})` : r.returned.map((p) => `(${p.document}, ${p.line}) ${p.similarity}`).join("; ");
  console.log(`  ${r.ok ? "ok  " : "MISS"} ${r.id} want ${want}; got ${got}`);
}
show(report);
const problems = belowMinimums(report, evalFile.minimums[embedderName]);
if (problems.length) {
  console.error(`Retrieval got worse: ${problems.join("; ")}.`);
  process.exit(1);
}
console.log("At or above the minimums.");
