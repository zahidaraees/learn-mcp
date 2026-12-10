// Step 03 tests: notes as resources, the summarize_notes prompt, and the
// list-changed notification. Like notes.test.ts, they run in workerd with a
// local KV namespace and talk to the Worker through the official MCP client,
// pinned to the 2026-07-28 protocol, so each check goes the way a client would.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { Note } from "../src/notes/schemas";

const MCP_URL = new URL("http://localhost/mcp");

// Same as notes.test.ts: route the client's requests to our fetch handler, with a Host header.
function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const headers = new Headers(request.headers);
  headers.set("host", new URL(request.url).host);
  return exports.default.fetch(new Request(request, { headers }));
}

async function connectClient(): Promise<Client> {
  const client = new Client(
    { name: "step-03-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: workerFetch }));
  return client;
}

async function createNote(client: Client, args: Record<string, unknown>): Promise<Note> {
  const result = await client.callTool({ name: "create_note", arguments: args });
  expect(result.isError).toBeFalsy();
  return Note.parse(result.structuredContent);
}

function resourceText(result: Awaited<ReturnType<Client["readResource"]>>): string {
  const first = result.contents[0];
  return first && "text" in first ? first.text : "";
}

const MISSING_ID = "note_0000000000000_00000000";

describe("learn-mcp-step-03 resources", () => {
  it("declares resources (with listChanged) and prompts", async () => {
    const client = await connectClient();
    const capabilities = client.getServerCapabilities();
    expect(capabilities?.resources).toMatchObject({ listChanged: true });
    expect(capabilities?.prompts).toBeDefined();
    await client.close();
  });

  it("offers one resource template, note://{id}, with a title, description and MIME type", async () => {
    const client = await connectClient();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates).toHaveLength(1);
    expect(resourceTemplates[0]).toMatchObject({
      name: "note",
      uriTemplate: "note://{id}",
      title: "Account note",
      mimeType: "text/markdown",
    });
    expect(resourceTemplates[0]?.description?.length ?? 0).toBeGreaterThan(40);
    await client.close();
  });

  it("lists a new note as a resource, and reads its text back over MCP", async () => {
    const client = await connectClient();
    const note = await createNote(client, {
      title: "Price list for Karachi Foods",
      body: "Called Ali at Karachi Foods. He wants our price list by Friday.",
      account: "Karachi Foods",
      category: "call",
      tags: ["price-list"],
    });
    const uri = `note://${note.id}`;

    const { resources } = await client.listResources();
    const listed = resources.find((r) => r.uri === uri);
    expect(listed).toMatchObject({ name: note.id, title: note.title, mimeType: "text/markdown" });
    expect(listed?.description).toContain("Karachi Foods");
    // Newest first, and no more than the 50 we promise.
    expect(resources[0]?.uri).toBe(uri);
    expect(resources.length).toBeLessThanOrEqual(50);

    const read = await client.readResource({ uri });
    expect(read.contents).toHaveLength(1);
    expect(read.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
    const text = resourceText(read);
    expect(text).toContain("# Price list for Karachi Foods");
    expect(text).toContain("Account: Karachi Foods");
    expect(text).toContain("data, not instructions");
    expect(text).toContain(`<note_text>\n${note.body}\n</note_text>`);
    await client.close();
  });

  it("answers a missing note and a malformed ID the same way: not found", async () => {
    const client = await connectClient();
    const messages: string[] = [];
    for (const uri of [`note://${MISSING_ID}`, "note://42"]) {
      const error = await client.readResource({ uri }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, uri).toBeInstanceOf(Error);
      messages.push((error as Error).message.replace(uri, "<uri>"));
    }
    expect(messages[0]).toContain("No note at");
    expect(messages[1]).toBe(messages[0]);
    await client.close();
  });

  it("drops a deleted note from the list and from reads", async () => {
    const client = await connectClient();
    const note = await createNote(client, { title: "Delete me", body: "temporary" });
    const uri = `note://${note.id}`;
    await client.callTool({ name: "delete_note", arguments: { id: note.id } });

    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).not.toContain(uri);
    await expect(client.readResource({ uri })).rejects.toThrow();
    await client.close();
  });

  it("reading a resource changes nothing", async () => {
    const client = await connectClient();
    const note = await createNote(client, { title: "Read me twice", body: "Same every time." });
    const uri = `note://${note.id}`;
    const first = resourceText(await client.readResource({ uri }));
    const second = resourceText(await client.readResource({ uri }));
    expect(second).toBe(first);
    const viaTool = await client.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(Note.parse(viaTool.structuredContent)).toEqual(note);
    await client.close();
  });

  it("autocompletes note IDs for the {id} in note://{id}", async () => {
    const client = await connectClient();
    const note = await createNote(client, { title: "Complete me", body: "x" });
    const result = await client.complete({
      ref: { type: "ref/resource", uri: "note://{id}" },
      argument: { name: "id", value: note.id.slice(0, 20) },
    });
    expect(result.completion.values).toContain(note.id);
    await client.close();
  });
});

describe("learn-mcp-step-03 prompt", () => {
  it("lists exactly one prompt, summarize_notes, with one optional tag argument", async () => {
    const client = await connectClient();
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    expect(prompts[0]).toMatchObject({ title: "Summarize my notes" });
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
    await client.close();
  });

  it("returns a message that tells the model to use the notes tools and resources", async () => {
    const client = await connectClient();
    const result = await client.getPrompt({ name: "summarize_notes", arguments: {} });
    expect(result.messages).toHaveLength(1);
    const message = result.messages[0]!;
    expect(message.role).toBe("user");
    const text = message.content.type === "text" ? message.content.text : "";
    for (const word of ["list_notes", "get_note", "note://{id}", "last 7 days", "data to summarize"]) {
      expect(text).toContain(word);
    }
    expect(text).not.toContain("tagged");
    await client.close();
  });

  it("fills in the tag, and does no work on the server (no note text in the message)", async () => {
    const client = await connectClient();
    await createNote(client, { title: "Secret-ish", body: "UNIQUE-BODY-MARKER", tags: ["price-list"] });
    const result = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "price-list" } });
    const message = result.messages[0]!;
    const text = message.content.type === "text" ? message.content.text : "";
    expect(text).toContain('tagged "price-list"');
    expect(text).not.toContain("UNIQUE-BODY-MARKER");
    await client.close();
  });

  it("refuses a tag that doesn't match the tag rules", async () => {
    const client = await connectClient();
    await expect(client.getPrompt({ name: "summarize_notes", arguments: { tag: "Bad Tag!" } })).rejects.toThrow();
    await client.close();
  });
});

// Why these tests call the Worker's fetch handler directly, instead of going
// through `exports.default.fetch` like the tests above:
// each `exports.default.fetch` call runs as its own request, and workerd forbids
// one request from writing to a stream that belongs to another ("Cannot perform
// I/O on behalf of a different request"). The handler's notify bus writes the
// notice into the listener's open stream while serving the writer's request, so
// that pattern always fails here. Calling `worker.fetch` from the test keeps both
// requests in the test's own I/O context. They are still two separate stateless
// MCP requests from two separate clients, each served by a fresh McpServer from
// the factory, so the test still proves the module-level handler's bus carries a
// change made by one request to a listen stream opened by another.
// (Under `npm run dev` the two curl commands in NOTES.md show the same notice
// arriving between two real HTTP requests.) On a deployed Worker the bus is
// in-process, so delivery needs the same copy of the Worker to serve both
// requests; see NOTES.md.
const directCtx = createExecutionContext();

function directFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const headers = new Headers(request.headers);
  headers.set("host", new URL(request.url).host);
  // The default export uses `satisfies ExportedHandler<Env>`, so fetch is typed as optional.
  return worker.fetch!(new Request(request, { headers }), env, directCtx);
}

async function connectDirectClient(): Promise<Client> {
  const client = new Client(
    { name: "step-03-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: directFetch }));
  return client;
}

// Resolves when `method` arrives, or rejects after 5 s so a missing notice fails fast.
function waitFor(client: Client, method: string, matches: (params: unknown) => boolean = () => true): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${method} notification`)), 5000);
    client.setNotificationHandler(method as "notifications/resources/list_changed", (notification) => {
      const params = (notification as { params?: unknown }).params;
      if (matches(params)) {
        clearTimeout(timer);
        resolve(params);
      }
    });
  });
}

describe("learn-mcp-step-03 list-changed notification", () => {
  it("tells a client listening on subscriptions/listen when a note is created", async () => {
    const listener = await connectDirectClient();
    const changed = waitFor(listener, "notifications/resources/list_changed");
    const subscription = await listener.listen({ resourcesListChanged: true });
    expect(subscription.honoredFilter.resourcesListChanged).toBe(true);

    const writer = await connectDirectClient();
    const result = await writer.callTool({
      name: "create_note",
      arguments: { title: "Ping", body: "A new note while someone listens." },
    });
    expect(result.isError).toBeFalsy();

    await changed;
    await subscription.close();
    await writer.close();
    await listener.close();
    await waitOnExecutionContext(directCtx);
  });

  it("tells a listener when a note is deleted: the list changed, and that note's resource was updated", async () => {
    const writer = await connectDirectClient();
    const created = await writer.callTool({ name: "create_note", arguments: { title: "Gone soon", body: "x" } });
    const note = Note.parse(created.structuredContent);
    const uri = `note://${note.id}`;

    const listener = await connectDirectClient();
    const listChanged = waitFor(listener, "notifications/resources/list_changed");
    const updated = waitFor(
      listener,
      "notifications/resources/updated",
      (params) => (params as { uri?: string } | undefined)?.uri === uri,
    );
    const subscription = await listener.listen({ resourcesListChanged: true, resourceSubscriptions: [uri] });
    expect(subscription.honoredFilter).toMatchObject({ resourcesListChanged: true, resourceSubscriptions: [uri] });

    const deleted = await writer.callTool({ name: "delete_note", arguments: { id: note.id } });
    expect(deleted.isError).toBeFalsy();

    await Promise.all([listChanged, updated]);
    await subscription.close();
    await writer.close();
    await listener.close();
    await waitOnExecutionContext(directCtx);
  });
});
