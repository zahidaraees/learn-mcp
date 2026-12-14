// One Zod schema per tool input and output. Each one is the TypeScript type,
// the runtime check and the JSON Schema the model reads, so the descriptions
// here are written for the model.
//
// Inputs are strict objects: an unknown key (such as an org_id the model made
// up) is refused, because the company always comes from the verified token.
import { z } from "zod";

// --- Shared shapes ---------------------------------------------------------------------

/** A cell in a result row. Money and counts are numbers; names and dates are text. */
export const Cell = z.union([z.string(), z.number(), z.null()]);
export const Row = z.record(z.string(), Cell);
export type Row = z.infer<typeof Row>;

const IsoDate = z.iso.date().describe("A date as YYYY-MM-DD, such as 2025-03-31.");

// --- describe_schema ----------------------------------------------------------------------

export const SCHEMA_TABLES = ["categories", "customers", "products", "orders", "order_items", "flat_sales"] as const;
export type SchemaTable = (typeof SCHEMA_TABLES)[number];

export const DescribeSchemaInput = z.strictObject({
  table: z
    .enum(SCHEMA_TABLES)
    .optional()
    .describe(
      "One table to describe. Leave it out to describe the whole sales database. " +
        '"flat_sales" is the old spreadsheet, kept to compare with the normalized tables.',
    ),
});

const ColumnInfo = z.object({
  name: z.string(),
  type: z.string().describe("The Postgres type, such as bigint, text or numeric(12,2)."),
  nullable: z.boolean().describe("True if the column may be empty (NULL)."),
  description: z.string().nullable().describe("What the column holds, from the database's own comments."),
});

const ForeignKey = z.object({
  columns: z.array(z.string()).describe("The columns in this table that point at another table."),
  referencesTable: z.string(),
  referencesColumns: z.array(z.string()),
  onDelete: z
    .enum(["no action", "restrict", "cascade", "set null", "set default"])
    .describe("What happens to this row when the row it points at is deleted."),
});

export const TableInfo = z.object({
  name: z.string().describe("The table name. flat_sales is in the staging schema; the rest are in public."),
  purpose: z.string().nullable().describe("What the table is for."),
  columns: z.array(ColumnInfo),
  primaryKey: z.array(z.string()).describe("The columns that identify one row. org_id (the company) is always one of them."),
  foreignKeys: z.array(ForeignKey),
  uniqueKeys: z.array(z.array(z.string())).describe("Other column sets that must be unique."),
  checks: z.array(z.string()).describe("CHECK rules the database enforces on every row."),
  rowCount: z.number().int().describe("How many rows the user's own company has in this table."),
});

export const DescribeSchemaOutput = z.object({
  tables: z.array(TableInfo),
  relationships: z
    .array(
      z.object({
        from: z.string().describe("The parent table (the 'one' side)."),
        to: z.string().describe("The child table (the 'many' side), which holds the foreign key."),
        kind: z.literal("one-to-many"),
        via: z.array(z.string()).describe("The foreign key columns in the child table."),
      }),
    )
    .describe("How the tables link, read from their foreign keys."),
});
export type DescribeSchemaOutput = z.infer<typeof DescribeSchemaOutput>;

// --- answer_business_question ---------------------------------------------------------------

export const BUSINESS_QUESTIONS = {
  monthly_revenue: "Revenue and number of orders for each month.",
  top_products: "The products that brought in the most revenue, with units sold.",
  top_customers: "The customers who spent the most (the best customers), with their order count.",
  revenue_by_category: "Revenue and units for each product category, with each category's share of the total.",
  revenue_by_city: "Revenue for each customer city, with how many customers are in it.",
  average_order_value: "The average value of an order, for each month.",
  new_customers_by_month: "How many customers placed their first ever order in each month.",
  repeat_customer_rate: "How many customers ordered more than once, as a share of all customers who ordered.",
  slow_moving_products: "The products that sold the fewest units, including any that didn't sell at all.",
  sold_vs_list_price: "Products whose sales were at a price different from today's list price (such as before a price change).",
} as const;
export type BusinessQuestion = keyof typeof BUSINESS_QUESTIONS;
const QUESTION_NAMES = Object.keys(BUSINESS_QUESTIONS) as [BusinessQuestion, ...BusinessQuestion[]];

export const AnswerBusinessQuestionInput = z
  .strictObject({
    question: z
      .enum(QUESTION_NAMES)
      .describe(
        "Which question to answer:\n" +
          Object.entries(BUSINESS_QUESTIONS)
            .map(([name, meaning]) => `- ${name}: ${meaning}`)
            .join("\n"),
      ),
    from: IsoDate.optional().describe(
      "The first day to include, as YYYY-MM-DD. Leave it out to start at the company's first sale.",
    ),
    to: IsoDate.optional().describe("The last day to include, as YYYY-MM-DD. Leave it out to end at the company's latest sale."),
    limit: z
      .number()
      .int()
      .min(1, "limit must be at least 1")
      .max(25, "limit must be 25 or fewer")
      .default(10)
      .describe("For ranked questions (top_products, top_customers and so on), how many rows to return, from 1 to 25. Defaults to 10."),
  })
  .refine((input) => !input.from || !input.to || input.from <= input.to, {
    message: "from must be on or before to.",
    path: ["from"],
  });
export type AnswerBusinessQuestionInput = z.infer<typeof AnswerBusinessQuestionInput>;

export const ColumnMeta = z.object({
  name: z.string().describe("The key of this column in each row."),
  label: z.string().describe("A heading for the column."),
  unit: z.enum(["PKR", "count", "percent", "text", "date", "month"]).describe("How to read the values. PKR is Pakistani rupees."),
});
export type ColumnMeta = z.infer<typeof ColumnMeta>;

export const AnswerBusinessQuestionOutput = z.object({
  question: z.enum(QUESTION_NAMES),
  period: z
    .object({ from: z.string(), to: z.string() })
    .nullable()
    .describe("The dates the answer covers, or null when the company has no sales yet."),
  columns: z.array(ColumnMeta),
  rows: z.array(Row),
  rowCount: z.number().int(),
  truncated: z.boolean().describe("True when more rows exist than were returned; raise limit to see more."),
  summary: z.string().describe("A one-line answer in plain words."),
});
export type AnswerBusinessQuestionOutput = z.infer<typeof AnswerBusinessQuestionOutput>;

// --- compare_designs ---------------------------------------------------------------------

export const COMPARISONS = {
  customer_cities: "Customers the old spreadsheet shows in more than one city, against their one row in customers.",
  product_prices: "Products the spreadsheet shows at more than one price, against the list price and the price kept on each sale.",
  category_names: "Category names as typed in the spreadsheet (misspellings included), against the categories table.",
  revenue_by_customer: "Revenue per customer from a simple spreadsheet total, against the normalized tables.",
  order_line_count: "How many order lines each design holds, and what a delete or insert would lose.",
} as const;
export type Comparison = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [Comparison, ...Comparison[]];

export const CompareDesignsInput = z.strictObject({
  question: z
    .enum(COMPARISON_NAMES)
    .describe(
      "Which comparison to run:\n" +
        Object.entries(COMPARISONS)
          .map(([name, meaning]) => `- ${name}: ${meaning}`)
          .join("\n"),
    ),
});

const DesignResult = z.object({
  rows: z.array(Row).describe("Up to 20 rows of this design's answer."),
  rowCount: z.number().int(),
});

export const ANOMALY_KINDS = ["update", "insert", "delete", "multi_value_cell"] as const;

export const CompareDesignsOutput = z.object({
  question: z.enum(COMPARISON_NAMES),
  flat: DesignResult.describe("The answer from the old spreadsheet, staging.flat_sales."),
  normalized: DesignResult.describe("The answer from the normalized tables."),
  differences: z
    .array(
      z.object({
        key: z.string().describe("What the difference is about, such as a customer or product name."),
        flatValue: z.string(),
        normalizedValue: z.string(),
        note: z.string(),
      }),
    )
    .describe("Where the two designs disagree."),
  anomalies: z
    .array(
      z.object({
        kind: z.enum(ANOMALY_KINDS),
        description: z.string(),
        example: z.string().describe("A real example from this company's data."),
      }),
    )
    .describe("The problems in the flat design that cause these differences."),
  explanation: z.string().describe("Why the normalized design gives one consistent answer."),
});
export type CompareDesignsOutput = z.infer<typeof CompareDesignsOutput>;
