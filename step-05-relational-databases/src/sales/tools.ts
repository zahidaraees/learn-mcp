// The three read-only sales tools: describe_schema, answer_business_question
// and compare_designs.
//
// Every handler:
// 1. checks the scope and role first (guard.ts), on every call;
// 2. takes the company ONLY from the verified identity, never from an argument;
// 3. runs fixed SQL in a read-only transaction (db/client.ts);
// 4. returns a short text answer plus structuredContent that matches its outputSchema;
// 5. turns a failure into a clear tool error with an ID to find it in the logs.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { toolAccessError } from "../auth/guard";
import type { Identity } from "../auth/identity";
import { DatabaseNotConfiguredError, withReadOnly } from "../db/client";
import { compareDesigns } from "./compare";
import { describeSchema } from "./describe";
import { answerQuestion } from "./questions";
import {
  AnswerBusinessQuestionInput,
  AnswerBusinessQuestionOutput,
  CompareDesignsInput,
  CompareDesignsOutput,
  DescribeSchemaInput,
  DescribeSchemaOutput,
} from "./schemas";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Runs one tool's work with access checks and error handling around it. */
async function run<T extends Record<string, unknown>>(
  identity: Identity,
  toolName: string,
  work: () => Promise<{ text: string; data: T }>,
): Promise<CallToolResult> {
  const denied = toolAccessError(identity, toolName);
  if (denied) return denied;
  try {
    const { text, data } = await work();
    return { content: [{ type: "text", text }], structuredContent: data };
  } catch (error) {
    if (error instanceof DatabaseNotConfiguredError) {
      return { isError: true, content: [{ type: "text", text: "The sales database isn't configured on this server yet. Tell the user to ask the server's owner to set DATABASE_URL." }] };
    }
    const errorId = randomUUID();
    // The company and user go into the log, so a failure can be traced; the error text stays in the log only.
    console.error(JSON.stringify({ tool: toolName, errorId, orgId: identity.orgId, userId: identity.userId, error: String(error) }));
    return {
      isError: true,
      content: [{ type: "text", text: `The sales database couldn't answer just now. Try again in a moment. (Error ID ${errorId})` }],
    };
  }
}

export function registerSalesTools(server: McpServer, databaseUrl: string | undefined, identity: Identity): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the user's sales database: its tables (customers, categories, products, orders, order_items, and " +
        "flat_sales, the old spreadsheet), their columns, primary and foreign keys, unique and CHECK rules, how the " +
        "tables link, and how many rows the user's company has in each. Use it before explaining the database design or " +
        "normal forms, or when you need to know what data exists. It returns no sample rows; to answer a business " +
        "question use answer_business_question.",
      inputSchema: DescribeSchemaInput,
      outputSchema: DescribeSchemaOutput,
      annotations: READ_ONLY,
    },
    ({ table }) =>
      run(identity, "describe_schema", async () => {
        const data = await withReadOnly(databaseUrl, (db) => describeSchema(db, identity.orgId, table));
        const text = data.tables
          .map((t) => {
            const fks = t.foreignKeys.map((fk) => `${fk.columns.join(", ")} -> ${fk.referencesTable}`).join("; ");
            return (
              `- ${t.name} (${t.rowCount} rows): ${t.purpose ?? ""}\n` +
              `  key (${t.primaryKey.join(", ")}); columns ${t.columns.map((c) => c.name).join(", ")}` +
              (fks ? `\n  links: ${fks}` : "")
            );
          })
          .join("\n");
        return { text: `The sales database, for your company:\n${text}`, data };
      }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the user's own sales by running one of ten fixed, reviewed queries: monthly revenue, " +
        "top products, top (best) customers, revenue by category, revenue by city, average order value, new customers " +
        "by month, repeat customer rate, slow-moving products, or sales made at a price other than today's list price. " +
        "Pick the closest question; you can't send SQL. Optionally narrow it to a period with from and to " +
        "(YYYY-MM-DD); without them it covers all of the company's sales. Amounts are in Pakistani rupees (PKR). " +
        "Use it for questions such as 'who bought the most last month?' or 'what sells best?'.",
      inputSchema: AnswerBusinessQuestionInput,
      outputSchema: AnswerBusinessQuestionOutput,
      annotations: READ_ONLY,
    },
    (input) =>
      run(identity, "answer_business_question", async () => {
        const data = await withReadOnly(databaseUrl, (db) => answerQuestion(db, identity.orgId, input));
        const preview = data.rows
          .slice(0, 10)
          .map((row) => `- ${data.columns.map((c) => `${c.label}: ${row[c.name] ?? "-"}`).join(", ")}`)
          .join("\n");
        const more = data.truncated ? "\nThere are more rows; raise limit to see them." : "";
        return { text: `${data.summary}${preview ? `\n${preview}` : ""}${more}`, data };
      }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized design",
      description:
        "Run the same question on the old flat sales spreadsheet and on the normalized tables, and show where they " +
        "disagree and which anomaly (update, insert, delete, or several values in one cell) causes it, using the " +
        "user's own data. Use it when the user asks why the old spreadsheet gave wrong or contradictory answers (for " +
        "example a customer with two cities, a product with two prices, a misspelled category, totals that don't add " +
        "up) or what normalization fixed.",
      inputSchema: CompareDesignsInput,
      outputSchema: CompareDesignsOutput,
      annotations: READ_ONLY,
    },
    ({ question }) =>
      run(identity, "compare_designs", async () => {
        const data = await withReadOnly(databaseUrl, (db) => compareDesigns(db, identity.orgId, question));
        const diffs = data.differences
          .slice(0, 8)
          .map((d) => `- ${d.key}: spreadsheet says ${d.flatValue}; normalized says ${d.normalizedValue}.`)
          .join("\n");
        const anomalies = data.anomalies.map((a) => `- ${a.kind} anomaly: ${a.description} Example: ${a.example}`).join("\n");
        const text =
          `${data.differences.length} difference(s) between the spreadsheet and the normalized tables.\n` +
          (diffs ? `${diffs}\n` : "") +
          `Why:\n${anomalies}\n${data.explanation}`;
        return { text, data };
      }),
  );
}
