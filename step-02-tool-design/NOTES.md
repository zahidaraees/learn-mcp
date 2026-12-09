Live MCP URL: https://learn-mcp-step-02.zahidaraeesi.workers.dev/mcp

> Check this URL after `npm run deploy`: Wrangler prints the real one, which should match the step 01 subdomain.

# Step 02 notes

Step 01's demo tools (`greet`, `get_time`) are replaced by four notes tools for Stockroom's sales reps: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes are stored in Cloudflare Workers KV, bound as `NOTES`. Every tool has a tight Zod 4 input schema, an output schema with `structuredContent` plus a short text summary, annotations, and errors the model can recover from.

## Files

- `src/index.ts`: the Worker. `createMcpHandler` is created once at module level. Its factory builds a fresh `McpServer` on every request and registers the notes tools with `env.NOTES`. The factory gets no `env` argument, so it reads `env` from `cloudflare:workers`. `/` is a health check.
- `src/notes/schemas.ts`: every Zod schema (inputs, outputs, `Note`, `NoteSummary`). One schema gives the TypeScript type, the run-time check and the JSON Schema the model sees.
- `src/notes/store.ts`: the only file that touches KV.
- `src/notes/tools.ts`: the four tools, with their names, descriptions, annotations, results and errors.
- `src/bad/notes-bad.ts`: a deliberately bad `notes` tool, kept for the comparison only and **not registered** on the server.
- `DESIGN-COMPARISON.md`: the bad tool and the good tools side by side, and why the good ones get called correctly.
- `test/notes.test.ts`: 17 tests that run in workerd against a local KV, through the official MCP client pinned to protocol 2026-07-28.
- `wrangler.jsonc`: Worker `learn-mcp-step-02`, `compatibility_date` 2026-12-09 (the UTC date it was created), and the `NOTES` KV binding.

## The tools

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Summaries, newest first. `limit` from 1 to 50 (default 20), with a `cursor` / `nextCursor` for paging. No full text. | `readOnlyHint: true`, `idempotentHint: true` |
| `get_note` | One note in full by ID. The body is labelled as user-written data, not instructions. | `readOnlyHint: true`, `idempotentHint: true` |
| `create_note` | `title` (1–120 characters), `body` (1–4,000), optional `account`, `category` enum (`call`, `meeting`, `follow_up`, `general`; default `general`), up to 5 lowercase `tags`. Returns the note with its new ID. | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `delete_note` | Permanently deletes one note by ID and returns its ID and title. | `destructiveHint: true`, `idempotentHint: true` |

All four have `openWorldHint: false`, because they only touch our own KV.

**How the hosts use the hints:** Claude and ChatGPT read the annotations when deciding whether to ask the user before a call. A `readOnlyHint` tool may run without a prompt. A `destructiveHint` tool, or one with no hints at all, gets a confirmation the user approves first. The annotations are hints, not enforcement, so in step 16 `delete_note` gets a real confirmation through elicitation.

## Choices I made

- **KV, not memory.** Cloudflare runs many copies of the Worker, and any copy can answer the next call. A `Map` in the module would hold one copy's notes only, and lose them when that copy is recycled. KV is shared by every copy. It is eventually consistent (a write can take up to a minute to reach other regions), which is fine for notes.
- **Newest first without a second index.** A note's ID is `note_<9999999999999 - Date.now()>_<8 random hex>`, so KV's alphabetical key order is newest first. The random part means two notes made in the same millisecond never collide.
- **KV metadata for listings.** Each key stores `{ title, account, category, createdAt }` as metadata, so `list_notes` builds its summaries from one `list()` call instead of reading every note.
- **Errors are results, not exceptions.** A note that isn't found, a stale cursor or a storage failure each return `isError: true` with the next step ("Call list_notes…"). Bad input is refused by the schema before the handler runs, with messages written for the model.
- **No secrets in this step,** so there is no `.dev.vars`. The KV namespace ID in `wrangler.jsonc` is not a secret.

## Run, test and deploy

```powershell
cd step-02-tool-design
npm install
npx wrangler kv namespace create learn-mcp-step-02-notes   # once; paste the printed id into wrangler.jsonc
npm run typecheck   # wrangler types && tsc
npm test            # vitest run, in workerd, with a local KV
npm run dev         # local server on http://localhost:8787/mcp (uses a local KV, not the live one)
npm run deploy      # wrangler deploy
```

**MCP Inspector (local):** with `npm run dev` running, start `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter `http://localhost:8787/mcp` and connect. Then **List Tools**, and call `create_note` → `list_notes` → `get_note` → `delete_note`. Try a bad ID such as `42` and check the error says what to do.

## Tool-selection prompts (Claude and ChatGPT)

None of these name a tool. The expected tool is in brackets.

1. "Make a note that I called Ali at Karachi Foods and he wants our price list by Friday." (`create_note`, category `call`, account `Karachi Foods`)
2. "What account notes do we have so far?" (`list_notes`)
3. "Show me everything in the Karachi Foods price list note." (`list_notes` to find the ID, then `get_note`)
4. "Jot down a follow-up: send Lahore Traders the new catalogue next Monday." (`create_note`, category `follow_up`)
5. "That Karachi Foods note is done now, please remove it." (`delete_note`, after which the host should ask you to confirm)

If a tool is never picked, change its name or the first words of its description to the words the prompt used.


## Practice
Built and tested four account notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) backed by Cloudflare Workers KV, deployed the server to `https://workers.dev`, and verified shared persistent storage across both Claude and ChatGPT.
https://learn-mcp-step-02.zahidaraeesi.workers.dev/mcp


## Reflection
- What I learned: How to design model-friendly MCP tools with clear descriptions, Zod schemas, tool annotations (`readOnlyHint`, `destructiveHint`), and persistent storage in Cloudflare Workers KV.
- What was hard and how I got past it: Creating and binding the Workers KV namespace ID in `wrangler.jsonc` without duplicating bindings, which I resolved by creating the namespace via Wrangler CLI and pasting the generated ID directly into the existing `NOTES` binding.
- What I will learn next on my own: How to expose MCP Resources and Prompts alongside tools so AI clients can browse reference data and use reusable workflows.
