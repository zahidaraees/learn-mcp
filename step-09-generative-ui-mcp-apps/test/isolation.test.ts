// Each company sees only its own sales data, the company comes only from the
// token, and roles are checked on every call against the database as it is now.
import { describe, expect, it } from "vitest";
import { AnswerBusinessQuestionOutput, CompareDesignsOutput, DescribeSchemaOutput } from "../src/sales/schemas";
import { newSeededUser, withOwnerDb } from "./db";
import {
  addToCompany,
  connectAs,
  firstText,
  getAccessToken,
  newConnectedUser,
  removeFromCompany,
  setRole,
  signUp,
} from "./helpers";

describe("sales data is per company", () => {
  it("a company with no data sees none of another company's, from any tool", async () => {
    const seeded = await newSeededUser("has-data");
    const empty = await newConnectedUser("no-data");

    const schema = DescribeSchemaOutput.parse(
      (await empty.client.callTool({ name: "describe_schema", arguments: {} })).structuredContent,
    );
    expect(schema.tables.every((t) => t.rowCount === 0)).toBe(true);

    const answer = AnswerBusinessQuestionOutput.parse(
      (await empty.client.callTool({ name: "answer_business_question", arguments: { question: "top_customers" } }))
        .structuredContent,
    );
    expect(answer.rows).toEqual([]);

    const comparison = CompareDesignsOutput.parse(
      (await empty.client.callTool({ name: "compare_designs", arguments: { question: "customer_cities" } })).structuredContent,
    );
    expect(comparison.differences).toEqual([]);
    expect(JSON.stringify(comparison)).not.toContain("Ayesha");

    await seeded.client.close();
    await empty.client.close();
  });

  it("two companies with the same IDs see only their own rows", async () => {
    // Both get copies of the demo data, so their customer IDs are the same.
    // A change in one must not show up in the other: the company decides, not the ID.
    const a = await newSeededUser("company-a");
    const b = await newSeededUser("company-b");
    await withOwnerDb((db) =>
      db.query("UPDATE customers SET name = 'Only In Company A' WHERE org_id = $1 AND name = 'Ayesha Traders'", [a.user.personalOrgId]),
    );

    const fromA = await a.client.callTool({ name: "answer_business_question", arguments: { question: "top_customers", limit: 25 } });
    const fromB = await b.client.callTool({ name: "answer_business_question", arguments: { question: "top_customers", limit: 25 } });
    expect(firstText(fromA)).toContain("Only In Company A");
    expect(JSON.stringify(fromB.structuredContent)).not.toContain("Only In Company A");
    expect(JSON.stringify(fromB.structuredContent)).toContain("Ayesha Traders");

    await a.client.close();
    await b.client.close();
  });

  it("the same person sees each company's data only when connected as that company", async () => {
    const owner = await newSeededUser("seeded-owner");
    const person = await signUp("two-hats");
    await addToCompany(person.id, owner.user.personalOrgId, "member");

    const asMember = await connectAs(await getAccessToken(person, owner.user.personalOrgId));
    const asSelf = await connectAs(await getAccessToken(person, person.personalOrgId));

    const inOwners = AnswerBusinessQuestionOutput.parse(
      (await asMember.callTool({ name: "answer_business_question", arguments: { question: "top_products" } })).structuredContent,
    );
    const inOwn = AnswerBusinessQuestionOutput.parse(
      (await asSelf.callTool({ name: "answer_business_question", arguments: { question: "top_products" } })).structuredContent,
    );
    expect(inOwners.rows.length).toBeGreaterThan(0); // a member may read their company's sales
    expect(inOwn.rows).toEqual([]);

    await owner.client.close();
    await asMember.close();
    await asSelf.close();
  });
});

describe("roles", () => {
  it("lets an admin list the company's members, and only their own company's", async () => {
    const admin = await newConnectedUser("admin");
    const member = await signUp("member");
    await addToCompany(member.id, admin.user.personalOrgId, "member");
    const outsider = await signUp("outsider");

    const result = await admin.client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError, firstText(result)).toBeFalsy();
    const { members, total } = result.structuredContent as { members: Array<{ email: string; role: string }>; total: number };
    expect(total).toBe(2);
    expect(members).toEqual([
      expect.objectContaining({ email: admin.user.email, role: "admin" }),
      expect.objectContaining({ email: member.email, role: "member" }),
    ]);
    expect(JSON.stringify(members)).not.toContain(outsider.email);
    await admin.client.close();
  });

  it("gives a member a clear 403-style error from the admin-only tool", async () => {
    const admin = await signUp("boss");
    const member = await signUp("staff");
    await addToCompany(member.id, admin.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(member, admin.personalOrgId));

    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("403 Forbidden");
    expect(firstText(result)).toContain('your role in this company is "member"');
    expect(result.structuredContent).toBeUndefined();
    await client.close();
  });

  it("applies a demotion on the very next call, without a new token", async () => {
    const admin = await signUp("demoted");
    const owner = await signUp("owner2");
    await addToCompany(admin.id, owner.personalOrgId, "admin");
    const client = await connectAs(await getAccessToken(admin, owner.personalOrgId));

    const before = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(before.isError).toBeFalsy();

    await setRole(admin.id, owner.personalOrgId, "member");
    const after = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(after.isError).toBe(true);
    await client.close();
  });

  it("cuts off a removed member on the very next call", async () => {
    const owner = await newSeededUser("owner3");
    const leaver = await signUp("leaver");
    await addToCompany(leaver.id, owner.user.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(leaver, owner.user.personalOrgId));
    expect((await client.callTool({ name: "describe_schema", arguments: {} })).isError).toBeFalsy();

    await removeFromCompany(leaver.id, owner.user.personalOrgId);
    await expect(client.callTool({ name: "describe_schema", arguments: {} })).rejects.toThrow();
    await client.close().catch(() => {});
    await owner.client.close();
  });
});
