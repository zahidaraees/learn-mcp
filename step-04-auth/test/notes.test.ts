// These tests run inside the Workers runtime (workerd) via @cloudflare/vitest-plugin,
// with a local, simulated KV namespace for the NOTES binding. They talk to the Worker
// through the official MCP client, pinned to the 2026-07-28 protocol, so each call is
// a real stateless MCP request to /mcp.
//
// They don't assume the store starts empty, so they pass whether or not the plugin
// gives each test its own storage.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { ListNotesOutput, Note, NOTE_ID_PATTERN } from "../src/notes/schemas";
import { ownerPrefix } from "../src/notes/store";
import { connectAs, getAccessToken, signUp, type TestUser, workerFetch } from "./helpers";

// Step 04: every MCP request needs a token now. All the tests in this file act
// as one signed-in user (created once, through the real OAuth flow), so they
// exercise the same notes tools as step 03, just for that user's own notes.
let session: Promise<{ user: TestUser; token: string }> | undefined;
function testSession() {
  session ??= signUp("notes").then(async (user) => ({ user, token: await getAccessToken(user) }));
  return session;
}

async function connectClient(): Promise<Client> {
  return connectAs((await testSession()).token);
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function firstText(result: ToolResult): string {
  const block = (result.content as Array<{ type: string; text?: string }>)[0];
  return block?.type === "text" ? (block.text ?? "") : "";
}

async function createNote(client: Client, args: Record<string, unknown>): Promise<Note> {
  const result = await client.callTool({ name: "create_note", arguments: args });
  expect(result.isError, firstText(result)).toBeFalsy();
  return Note.parse(result.structuredContent);
}

// A well-formed ID that no note will ever have.
const MISSING_ID = "note_0000000000000_00000000";

describe("learn-mcp-step-04 notes tools", () => {
  it("lists the four notes tools plus list_company_members, each with a title, output schema and the right annotations", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(60);
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
    }
    expect(byName.list_notes?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get_note?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.create_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.delete_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.list_company_members?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });

    // The schema's enum reaches the model, so it sees the allowed categories.
    const createProps = byName.create_note?.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(createProps.category?.enum).toEqual(["call", "meeting", "follow_up", "general"]);
    expect(byName.create_note?.inputSchema.required).toEqual(expect.arrayContaining(["title", "body"]));
    await client.close();
  });

  it("creates a note and reads it back with structured content and a text summary", async () => {
    const client = await connectClient();
    const created = await createNote(client, {
      title: "Price list for Karachi Foods",
      body: "Called Ali at Karachi Foods. He wants our price list by Friday.",
      account: "Karachi Foods",
      category: "call",
      tags: ["price-list"],
    });
    expect(created.id).toMatch(NOTE_ID_PATTERN);

    const result = await client.callTool({ name: "get_note", arguments: { id: created.id } });
    expect(result.isError).toBeFalsy();
    expect(Note.parse(result.structuredContent)).toEqual(created);
    // The body is labelled as data, not instructions.
    expect(firstText(result)).toContain("data, not instructions");
    expect(firstText(result)).toContain("<note_text>");
    await client.close();
  });

  it("applies defaults: category general, no tags, account null", async () => {
    const client = await connectClient();
    const note = await createNote(client, { title: "  Remember  ", body: "Check stock levels." });
    expect(note).toMatchObject({ title: "Remember", category: "general", tags: [], account: null });
    await client.close();
  });

  it("lists notes newest first, as summaries, and pages with nextCursor", async () => {
    const client = await connectClient();
    const ids: string[] = [];
    for (const title of ["first", "second", "third"]) {
      ids.push((await createNote(client, { title, body: `${title} note` })).id);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await client.callTool({
        name: "list_notes",
        arguments: cursor ? { limit: 2, cursor } : { limit: 2 },
      });
      expect(result.isError, firstText(result)).toBeFalsy();
      const page = ListNotesOutput.parse(result.structuredContent);
      expect(page.notes.length).toBeLessThanOrEqual(2);
      // Summaries only: no full text in a listing.
      for (const n of page.notes) expect(n).not.toHaveProperty("body");
      seen.push(...page.notes.map((n) => n.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(seen).toEqual(expect.arrayContaining(ids));
    // Newest first: IDs hold a reversed timestamp, so newest-first is ascending key order.
    expect(seen).toEqual([...seen].sort());
    // The last note we created is listed no later than the first one.
    expect(seen.indexOf(ids[2]!)).toBeLessThanOrEqual(seen.indexOf(ids[0]!));
    await client.close();
  });

  it("returns a recoverable error, not an exception, for a note that doesn't exist", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "get_note", arguments: { id: MISSING_ID } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain(MISSING_ID);
    expect(firstText(result)).toContain("list_notes");
    await client.close();
  });

  it.each([
    ["get_note", { id: "42" }, "list_notes"],
    ["create_note", { title: "", body: "x" }, "title"],
    ["create_note", { title: "x".repeat(121), body: "x" }, "120"],
    ["create_note", { title: "x", body: "x", category: "urgent" }, "category"],
    ["create_note", { title: "x", body: "x", tags: ["Not OK"] }, "lowercase"],
    ["create_note", { title: "x" }, "body"],
    ["list_notes", { limit: 500 }, "50"],
  ])("rejects bad input to %s with a clear error: %j", async (name, args, hint) => {
    const client = await connectClient();
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain(hint);
    await client.close();
  });

  it("returns a recoverable error for a cursor KV doesn't recognise", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "list_notes", arguments: { cursor: "not-a-real-cursor" } });
    // Local KV may treat an unknown cursor as the end of the list; either way, no crash.
    if (result.isError) {
      expect(firstText(result)).toContain("without a cursor");
    } else {
      ListNotesOutput.parse(result.structuredContent);
    }
    await client.close();
  });

  it("deletes a note, then reports it missing on a second delete or a read", async () => {
    const client = await connectClient();
    const note = await createNote(client, { title: "Delete me", body: "temporary" });

    const deleted = await client.callTool({ name: "delete_note", arguments: { id: note.id } });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toEqual({ id: note.id, title: "Delete me", deleted: true });

    const read = await client.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(read.isError).toBe(true);
    const again = await client.callTool({ name: "delete_note", arguments: { id: note.id } });
    expect(again.isError).toBe(true);
    expect(firstText(again)).toContain("list_notes");
    await client.close();
  });

  it("keeps notes in KV, not in memory: a brand-new client and server instance reads them", async () => {
    const writer = await connectClient();
    const note = await createNote(writer, { title: "Shared", body: "Every copy of the Worker sees me." });
    await writer.close();

    // The note is in the KV namespace itself, under the owner's company and user prefix...
    const { user } = await testSession();
    const prefix = ownerPrefix({ orgId: user.personalOrgId, userId: user.id });
    expect(await env.NOTES.get(`${prefix}${note.id}`, "json")).toMatchObject({ id: note.id, title: "Shared" });

    // ...and a new connection, served by a new McpServer, reads it back.
    const reader = await connectClient();
    const result = await reader.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ id: note.id, body: "Every copy of the Worker sees me." });
    await reader.close();
  });

  it("handles 20 concurrent creates without mixing them up", async () => {
    const client = await connectClient();
    const titles = Array.from({ length: 20 }, (_, i) => `note-${i}`);
    const results = await Promise.all(
      titles.map((title) => client.callTool({ name: "create_note", arguments: { title, body: title } })),
    );
    const notes = results.map((r) => Note.parse(r.structuredContent));
    notes.forEach((n, i) => expect(n).toMatchObject({ title: titles[i], body: titles[i] }));
    expect(new Set(notes.map((n) => n.id)).size).toBe(20);
    await client.close();
  });

  it("answers a health check at / and 404 elsewhere", async () => {
    const health = await workerFetch("/");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ service: "learn-mcp-step-04", status: "ok", mcpEndpoint: "/mcp" });

    const missing = await workerFetch("/nope");
    expect(missing.status).toBe(404);
  });
});
