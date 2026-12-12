// One rule per passage, with its number as the citation line (step 08, practice question 11).
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { PolicyFormatError, splitPolicy } from "../../src/search/passages";

describe("splitPolicy", () => {
  it("returns the title and one passage per numbered rule, joining a rule that runs over lines", () => {
    const parsed = splitPolicy(["# Returns", "", "Notes before the rules are ignored.", "1. Unopened goods within 14 days.", "2. Opened goods only if", "   they are faulty."].join("\n"));
    expect(parsed).toEqual({
      title: "Returns",
      rules: [
        { line: 1, content: "Unopened goods within 14 days." },
        { line: 2, content: "Opened goods only if they are faulty." },
      ],
    });
  });

  it("keeps the document's own numbers, so a citation matches what a person reads", () => {
    expect(splitPolicy("# T\n3. Third.\n7. Seventh.").rules.map((r) => r.line)).toEqual([3, 7]);
  });

  it("refuses a document without a title, without rules, or with a rule number used twice", () => {
    expect(() => splitPolicy("1. A rule.")).toThrow(PolicyFormatError);
    expect(() => splitPolicy("# Title only")).toThrow(/no numbered rules/);
    expect(() => splitPolicy("# T\n1. One.\n1. Again.")).toThrow(/appears twice/);
  });

  it("refuses documents and rules that are too large", () => {
    expect(() => splitPolicy(`# T\n1. ${"x".repeat(1001)}`)).toThrow(/longer than 1000/);
    expect(() => splitPolicy("x".repeat(20_001))).toThrow(/limit is 20000/);
  });
});

describe("the sample policies in db/policies", () => {
  // The tests run inside the Workers runtime, which can't read files from disk, so Vite
  // bundles the policy files into the test as text when it builds it.
  const files = import.meta.glob<string>("../../db/policies/*/*.md", { query: "?raw", import: "default", eager: true });
  const text = (set: string, doc: string) => files[`../../db/policies/${set}/${doc}.md`] ?? "";
  const load = (set: string, doc: string) => splitPolicy(text(set, doc));

  it("have the same three documents for both companies, all well formed", () => {
    for (const set of ["company-a", "company-b"]) {
      const docs = Object.keys(files).filter((f) => f.startsWith(`../../db/policies/${set}/`)).map((f) => f.split("/").pop()!).sort();
      expect(docs, set).toEqual(["credit-terms.md", "discounts.md", "returns.md"]);
      for (const doc of docs) expect(load(set, doc.replace(".md", "")).rules.length, `${set}/${doc}`).toBeGreaterThan(3);
    }
  });

  it("give company A a lower discount limit than company B, in rule 1 of discounts", () => {
    const limit = (set: string) => Number(/up to (\d+) percent/.exec(load(set, "discounts").rules[0]!.content)![1]);
    expect(limit("company-a")).toBe(10);
    expect(limit("company-b")).toBe(15);
  });
});
