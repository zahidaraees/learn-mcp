// Each user sees only their own notes, inside the company they connected as,
// and roles are checked on every call against the database as it is now.
import { describe, expect, it } from "vitest";
import { Note } from "../src/notes/schemas";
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

async function createNote(client: Awaited<ReturnType<typeof connectAs>>, title: string): Promise<Note> {
  const result = await client.callTool({ name: "create_note", arguments: { title, body: `${title} body` } });
  expect(result.isError, firstText(result)).toBeFalsy();
  return Note.parse(result.structuredContent);
}

describe("notes are per user", () => {
  it("one user can't read, list, delete or attach another user's note", async () => {
    const alice = await newConnectedUser("alice");
    const bob = await newConnectedUser("bob");
    const secret = await createNote(alice.client, "Alice's secret pricing");

    // get_note: the same answer as for a note that doesn't exist.
    const read = await bob.client.callTool({ name: "get_note", arguments: { id: secret.id } });
    expect(read.isError).toBe(true);
    expect(firstText(read)).toContain("You have no note with the ID");
    expect(firstText(read)).not.toContain("pricing");

    // list_notes: Bob's list never contains it.
    const list = await bob.client.callTool({ name: "list_notes", arguments: { limit: 50 } });
    expect(JSON.stringify(list.structuredContent)).not.toContain(secret.id);

    // delete_note: refused, and Alice still has her note.
    const del = await bob.client.callTool({ name: "delete_note", arguments: { id: secret.id } });
    expect(del.isError).toBe(true);
    const stillThere = await alice.client.callTool({ name: "get_note", arguments: { id: secret.id } });
    expect(stillThere.isError).toBeFalsy();

    // note://{id}: not found, and not in Bob's resource list.
    await expect(bob.client.readResource({ uri: `note://${secret.id}` })).rejects.toThrow(/No note/);
    const { resources } = await bob.client.listResources();
    expect(resources.map((r) => r.uri)).not.toContain(`note://${secret.id}`);

    // Autocomplete doesn't suggest it either.
    const completion = await bob.client.complete({
      ref: { type: "ref/resource", uri: "note://{id}" },
      argument: { name: "id", value: secret.id.slice(0, 10) },
    });
    expect(completion.completion.values).not.toContain(secret.id);

    await alice.client.close();
    await bob.client.close();
  });

  it("two users in the same company still have separate notes", async () => {
    const owner = await newConnectedUser("owner");
    const colleague = await signUp("colleague");
    await addToCompany(colleague.id, owner.user.personalOrgId, "member");
    const colleagueClient = await connectAs(await getAccessToken(colleague, owner.user.personalOrgId));

    const note = await createNote(owner.client, "Owner's own note");
    const read = await colleagueClient.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(read.isError).toBe(true);

    await owner.client.close();
    await colleagueClient.close();
  });

  it("the same person's notes in one company are not visible when they connect as another", async () => {
    const person = await signUp("two-hats");
    const other = await signUp("other-co");
    await addToCompany(person.id, other.personalOrgId, "member");

    const inPersonal = await connectAs(await getAccessToken(person, person.personalOrgId));
    const inOther = await connectAs(await getAccessToken(person, other.personalOrgId));
    const note = await createNote(inPersonal, "Personal company note");

    const read = await inOther.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(read.isError).toBe(true);

    await inPersonal.close();
    await inOther.close();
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
    const owner = await signUp("owner3");
    const leaver = await signUp("leaver");
    await addToCompany(leaver.id, owner.personalOrgId, "member");
    const token = await getAccessToken(leaver, owner.personalOrgId);
    const client = await connectAs(token);
    expect((await client.callTool({ name: "list_notes", arguments: {} })).isError).toBeFalsy();

    await removeFromCompany(leaver.id, owner.personalOrgId);
    await expect(client.callTool({ name: "list_notes", arguments: {} })).rejects.toThrow();
    await client.close().catch(() => {});
  });
});
