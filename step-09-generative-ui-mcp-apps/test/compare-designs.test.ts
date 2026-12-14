// compare_designs finds, in the company's own data, each anomaly the flat
// spreadsheet has and the normalized design removes.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CompareDesignsOutput, type Comparison } from "../src/sales/schemas";
import { newSeededUser } from "./db";
import { firstText } from "./helpers";

let client: Awaited<ReturnType<typeof newSeededUser>>["client"];
beforeAll(async () => {
  ({ client } = await newSeededUser("compare"));
});
afterAll(async () => {
  await client.close();
});

async function compare(question: Comparison): Promise<CompareDesignsOutput> {
  const result = await client.callTool({ name: "compare_designs", arguments: { question } });
  expect(result.isError, firstText(result)).toBeFalsy();
  return CompareDesignsOutput.parse(result.structuredContent);
}

describe("compare_designs", () => {
  it("customer_cities: the spreadsheet gives Ayesha Traders two cities; customers gives one", async () => {
    const out = await compare("customer_cities");
    const ayesha = out.differences.find((d) => d.key === "Ayesha Traders")!;
    expect(ayesha.flatValue).toMatch(/Lahore/);
    expect(ayesha.flatValue).toMatch(/Karachi/);
    expect(ayesha.normalizedValue).toBe("Karachi");
    expect(out.anomalies.map((a) => a.kind)).toContain("update");
  });

  it("product_prices: two prices for a product that changed price, and both kept correctly", async () => {
    const out = await compare("product_prices");
    const paper = out.differences.find((d) => d.key === "A4 Copy Paper (500 sheets)")!;
    expect(paper.flatValue).toContain("1,450.00");
    expect(paper.flatValue).toContain("1,600.00");
    expect(paper.normalizedValue).toContain("list price PKR 1,600.00");
  });

  it("category_names: finds the misspelled category", async () => {
    const out = await compare("category_names");
    expect(out.differences.map((d) => d.key)).toEqual(["Stationary"]);
    expect(out.anomalies.map((a) => a.kind)).toEqual(expect.arrayContaining(["update", "insert"]));
  });

  it("revenue_by_customer: the naive spreadsheet total is wrong in the ways the anomalies predict", async () => {
    const out = await compare("revenue_by_customer");
    const ayesha = out.differences.find((d) => d.key === "Ayesha Traders")!;
    expect(ayesha.note).toContain("split across 2 cities");
    expect(out.differences.some((d) => d.note.includes("one cell"))).toBe(true);
    expect(out.anomalies.map((a) => a.kind)).toEqual(expect.arrayContaining(["multi_value_cell", "update"]));
  });

  it("order_line_count: rows with lists hide order lines, and the delete anomaly names the product sold once", async () => {
    const out = await compare("order_line_count");
    const flat = out.flat.rows[0]!;
    expect(Number(flat.order_lines_inside)).toBeGreaterThan(Number(flat.spreadsheet_rows));
    expect(Number(out.normalized.rows[0]!.order_lines)).toBe(Number(flat.order_lines_inside));
    const del = out.anomalies.find((a) => a.kind === "delete")!;
    expect(del.example).toContain("Label Printer");
  });
});
