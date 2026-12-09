// ⚠️ A DELIBERATELY BAD tool, kept only for the comparison in DESIGN-COMPARISON.md.
// It is NOT registered on the deployed server (src/index.ts never imports it), so it
// can't confuse the model during the tool-selection tests. Every problem below is on
// purpose; the good versions are in src/notes/tools.ts.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // Problem 1: a vague name. "notes" matches nothing a user says ("save", "delete",
    // "customer", "account"), so a client that searches tool names may never load it.
    "notes",
    {
      // Problem 2: no title, and a description that says nothing about when to use it,
      // what it returns or which action is which.
      description: "Notes.",
      // Problem 3: a loose schema. `op` is free text ("del"? "remove"? "Delete"?), `q`
      // means an ID or a note body depending on `op`, and nothing has a length limit.
      inputSchema: z.object({ op: z.string(), q: z.string().optional() }),
      // Problem 4: no outputSchema and no annotations. Reading and deleting share one
      // tool, so the host can't let a read through while asking before a delete.
    },
    async ({ op, q }) => {
      if (op === "list") {
        // Problem 5: returns every note with full text, unpaged, as raw JSON.
        const all = await kv.list({ prefix: "note:" });
        const values = await Promise.all(all.keys.map((k) => kv.get(k.name)));
        return { content: [{ type: "text", text: JSON.stringify(values) }] };
      }
      if (op === "get") {
        // Problem 6: a missing note comes back as "null", a success the model can't
        // tell apart from an empty note.
        return { content: [{ type: "text", text: String(await kv.get(`note:${q}`)) }] };
      }
      if (op === "add") {
        // Problem 7: no validation, a non-sortable ID, and "ok" with no ID to refer to later.
        await kv.put(`note:${Date.now()}`, JSON.stringify({ body: q }));
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (op === "delete") {
        await kv.delete(`note:${q}`);
        return { content: [{ type: "text", text: "ok" }] };
      }
      // Problem 8: an opaque thrown error instead of a recoverable result that lists
      // the valid actions.
      throw new Error("ERR_BAD_OP");
    },
  );
}
