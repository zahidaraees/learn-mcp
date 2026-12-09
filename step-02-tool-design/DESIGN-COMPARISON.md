# Bad tool vs good tools

The deliberately bad version is `src/bad/notes-bad.ts`: one tool called `notes`. The good versions are the four tools in `src/notes/tools.ts`. The bad tool is never registered on the deployed server, so it can't affect the tool-selection tests in Claude and ChatGPT.

## Side by side

| | Bad: `notes` | Good: `list_notes`, `get_note`, `create_note`, `delete_note` |
| --- | --- | --- |
| **Name** | One vague word that matches none of a user's verbs. A client that searches tool names for words from the request ("save", "delete", "customer") may never load it. | A verb plus a noun, in the user's own words. The first words of each description repeat them: "account notes", "customer", "call". |
| **Description** | `"Notes."` The model has to guess what the tool does, what it returns and which `op` to send. | Each one says what the tool does, what it returns, when to use it, and which sibling to use instead ("call get_note for the full text", "call list_notes first if you don't have the ID"). |
| **Input schema** | `op: string`, `q?: string`. `op` is free text, so the model can send "del", "remove" or "Delete". `q` is an ID for one action and a note body for another, and nothing has a length limit. | One `z.object` per tool. IDs have a strict format, `category` is an enum the model can see, tags are capped at 5, text has length limits, and there are sensible defaults (`limit: 20`, `category: "general"`). A bad call fails before the handler runs, with a message saying how to fix it. |
| **Output** | Raw JSON strings, `"null"` or `"ok"`. A create returns no ID to refer to later, and `list` returns every note's full text, unpaged. | `structuredContent` that matches an `outputSchema`, plus a one-line text summary. Lists return summaries with a `nextCursor`, and creates return the new ID. |
| **Annotations** | None, and reads and deletes are the same tool. The host has to assume the worst case for every call, or can't tell a harmless list from a delete. | Read tools are `readOnlyHint: true`, so a host may let them run without asking. `delete_note` is `destructiveHint: true`, so the host can ask the user first. `openWorldHint: false` on all four, since they only touch our own KV. |
| **Errors** | A missing note looks like a success (`"null"`). An unknown `op` throws `ERR_BAD_OP`, which the model can't act on. | Errors are tool results with `isError: true` that say what happened and what to do next: "No note has the ID … Call list_notes to see the current note IDs." Storage failures say nothing was changed, and their details go to the logs, not to the model. |
| **Untrusted text** | Note bodies come back mixed into JSON with no label. | `get_note` wraps the body in `<note_text>` and says it is data written by a user, not instructions (book lesson 17.7). |

## Why the good version gets called correctly more often

1. **The model chooses from the name, description and schema alone.** It never reads the handler. `"Notes."` gives it nothing to choose with. "Save a new note about a customer account: a call, a meeting…" matches what a sales rep actually says.
2. **Some clients load tools by search.** claude.ai can show the model only the tools whose names and opening words match the request. `notes` matches far fewer requests than `create_note` described as "Save a new note about a customer account".
3. **Tight schemas turn guesses into choices.** With an enum, the model picks from a list it can see. With free text, every new wording is a possible bug, and the mistake only shows up deep in the handler.
4. **Separate tools get separate permissions.** Splitting reads from the delete is the only way the host can let `list_notes` run freely while asking before `delete_note`. One combined tool has to be treated as dangerous every time, or as safe every time.
5. **Errors that name the next step let the model recover in the same turn.** "Call list_notes to find the right ID" gets fixed straight away. `ERR_BAD_OP`, or a `"null"` that looks like success, leads the model to give up or to tell the user something false.
