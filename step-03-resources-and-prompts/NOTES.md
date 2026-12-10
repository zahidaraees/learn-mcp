Live MCP URL: https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp

> Replace this line after `npm run deploy`: Wrangler prints the real URL, which should use the same subdomain as step 02.

# Step 03 notes

The step 02 notes server now offers all three MCP primitives. The four notes tools stay as they were, each note is also a **resource** at `note://{id}`, and there is one **prompt**, `summarize_notes`. The same notes are reachable all three ways.

## Files

- `src/index.ts`: the Worker. `createMcpHandler` is created once at module level, and its factory builds a fresh `McpServer` per request that registers the tools, the resource template and the prompt. `notifyNotesChanged` uses the handler's `notify` controls to send `notifications/resources/list_changed`.
- `src/notes/schemas.ts`: every Zod schema. New in step 03: `NOTE_URI_TEMPLATE`, `noteUri()`, `NoteResourceVariables` and `SummarizeNotesArgs`.
- `src/notes/store.ts`: still the only file that touches KV. New: `listNoteIds()` for ID autocompletion.
- `src/notes/tools.ts`: the four tools. `create_note` and `delete_note` now call `onNotesChanged` after they succeed.
- `src/notes/resources.ts`: the `note://{id}` resource template, with its list, autocompletion and read.
- `src/notes/prompts.ts`: the `summarize_notes` prompt.
- `test/notes.test.ts`: the step 02 tool tests, renamed for step 03.
- `test/resources-prompts.test.ts`: resources, the prompt and the list-changed notification, through the official MCP client.
- `curl/listen.json`, `curl/create-note.json`: request bodies for the notification demo below.
- `wrangler.jsonc`: Worker `learn-mcp-step-03` with its own KV namespace, `learn-mcp-step-03-notes`, bound as `NOTES`.

Not copied from step 02: the deliberately bad `src/bad/notes-bad.ts` and `DESIGN-COMPARISON.md`, which belonged to step 02's lesson.

## The three primitives, and who controls each

| Primitive | Who decides to use it | In this server |
| --- | --- | --- |
| Tool | The **model**, while it answers | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The **app or the user**, who attaches it to the conversation | each note at `note://{id}` |
| Prompt | The **user**, who picks it from a menu | `summarize_notes` (optional `tag`) |

### The resource: `note://{id}`

- `resources/templates/list` shows one template, `note://{id}` ("Account note", `text/markdown`).
- `resources/list` shows the newest 50 notes, each with its title and a short description (category, account and date). The SDK's template list callback gets no cursor, so the list is a fixed page. Any older note can still be read by its URI, which is what the template is for.
- `resources/read` returns the note as markdown, with its body inside `<note_text>` and labelled as data, not instructions, the same way as `get_note`.
- A missing note and a malformed ID get the same "not found" error, so guessing IDs tells a caller nothing. In step 4 "not yours" will get that same answer.
- Reading changes nothing. A host may read a resource at any time and more than once, so anything with a side effect belongs in a tool.
- Results carry `ttlMs: 0` and `cacheScope: "private"`, so no shared cache keeps a stale or someone else's copy.
- Autocompletion: typing part of an ID in `note://{id}` suggests matching note IDs.

### The prompt: `summarize_notes`

It returns one user message that asks the model to summarize the last 7 days of notes (only those with the given tag, if there is one), grouped by account and with follow-ups listed separately. The message tells the model to use `list_notes` and `get_note`, or the `note://{id}` resource if it is already attached. `prompts/get` reads no notes and does no work. The model does the work afterwards, in the chat.

### Telling clients when the list changes

After `create_note` or `delete_note` succeeds, the server calls `mcpHandler.notify.resourcesChanged()`. For a delete it also calls `notify.resourceUpdated("note://<id>")`. Under the 2026-07-28 spec, a client receives these only while it holds a `subscriptions/listen` stream open.

**Why only listeners on the same handler hear it:** `notify` publishes on an in-process event bus that lives in one Worker isolate's memory. The `create_note` call and the listening stream must therefore be served by the same copy of the Worker. Locally, `wrangler dev` runs one copy, so the demo below works. In production Cloudflare runs many copies, and the copy that saves the note may not be the one holding your stream.

**Why that is fine for this step:** the notice is only a hint that the list changed. Lists are never cached (`ttlMs: 0`), so a client that misses the notice still sees the new note the next time it lists. Delivering the notice reliably across copies needs shared state, such as a Durable Object (step 11), and we never keep state in Worker memory.

### Watch the notification arrive (two terminals, PowerShell)

Start the server in the step folder with `npm run dev`. Then, in **terminal A**, open a listen stream and leave it running:

```powershell
curl.exe -N http://localhost:8787/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -H "MCP-Protocol-Version: 2026-07-28" `
  -H "Mcp-Method: subscriptions/listen" `
  --data "@curl/listen.json"
```

It prints `notifications/subscriptions/acknowledged` and then waits. In **terminal B**, create a note:

```powershell
curl.exe http://localhost:8787/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -H "MCP-Protocol-Version: 2026-07-28" `
  -H "Mcp-Method: tools/call" `
  -H "Mcp-Name: create_note" `
  --data "@curl/create-note.json"
```

Terminal A then prints an event with `"method":"notifications/resources/list_changed"`. Press Ctrl+C in terminal A to close it. The 2026-07-28 transport needs the `MCP-Protocol-Version`, `Mcp-Method` and (for a tool call) `Mcp-Name` headers, and the protocol version must also appear in the body's `_meta`. Without them the server answers with HTTP 400.

## Why MCP prompts are rarely used today, and how a skill differs

<!-- Prompt 4 in the step README asks for this section. Draft by Claude: check it against your own understanding and rewrite it in your words. -->

A prompt only does something when a person picks it from a menu, and clients show prompts in different ways (as a slash command, under a "+" menu, or not at all). So a prompt helps only users who know it exists and use a client that shows it. A prompt also loads its whole message at the moment it is picked, whether or not the model needs all of it.

A **skill served over MCP** (step 10) is a set of instructions published as a `skill://` resource:

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task needs it |
| When it loads | Its whole message, as soon as it is picked | Only a short description at first; the full instructions load on demand |
| Across clients | Depends on each client's prompt menu | Built on resources, which every client reads the same way; it travels with the connector |

For a reusable procedure such as "summarize this week's notes", a skill works better: the model can use it whenever a user asks in plain words, in any client. The prompt here stays small, as the bootcamp asks.

## Tool, resource or prompt? A review of every feature

<!-- Prompt 5 in the step README asks for this review. Draft by Claude: check it and make the reasoning your own. -->

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs it mid-answer, with arguments it chooses (`limit`, `cursor`) |
| `get_note` | Tool | The model fetches a note when it decides it needs one. It stays as the route to note text in clients that don't show resources |
| `create_note` | Tool | It writes data. A change of state is never a resource |
| `delete_note` | Tool (`destructiveHint`) | It is destructive and irreversible, so the host can ask before it runs |
| One note's text | Resource `note://{id}` | Fixed data at an address that a person attaches on purpose |
| Weekly summary | Prompt `summarize_notes` | A task the user starts from a menu |

**What could move, or change later:**

- `summarize_notes` → a skill in step 10, for the reasons above.
- `list_notes` could gain a `tag` filter, so the prompt (or a skill) doesn't have to check every note's tags itself.
- Not suggested: a `notes://recent` index resource, because it would duplicate `list_notes` and the resource list. Searching notes by a word should also stay a tool, because the model chooses the word.

## How Claude and ChatGPT show resources and prompts

- claude.ai / Claude Desktop: Shows available Prompts and Resources inside the chat box's "+" menu under the connected MCP server (`Zahidaraeesi MCP`), and Claude automatically discovers, reads, and summarizes the note resources when asked.
- ChatGPT (custom MCP server): Connects via the `/mcp` endpoint under Plugins (Add custom MCP) and calls the server's tools and resources during conversation to read and summarize the stored notes.
- MCP Inspector (`npx @modelcontextprotocol/inspector`, Streamable HTTP, `http://localhost:8787/mcp` or the live URL): the Resources, Prompts and Tools tabs show everything above.


## Practice questions

Practice: Completed the 15 CCDV-F practice questions in `step-03-resources-and-prompts/README.md` covering when to use Tools vs. Resources vs. Prompts, URI templates, and resource subscriptions, and checked my answers against the answer key.



## Reflection


- What I learned: How MCP Resources, Resource Templates, and Prompts complement Tools—allowing clients to read structured reference data and trigger reusable prompt workflows directly from the server.
- What was hard, and how I got past it: Managing multiple deployed MCP connectors across steps and ensuring resource subscriptions worked properly in tests, which I resolved by updating the server capabilities and disabling older step connectors during testing.
- What I will learn next on my own: How to add user authentication, organizations (multi-tenancy), and role-based access control using Better Auth and Cloudflare D1.

