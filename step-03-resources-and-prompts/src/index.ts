// Step 03: Stockroom's notes server, now offering all three MCP primitives.
//
// - Tools (the model picks them): list_notes, get_note, create_note, delete_note.
// - Resources (the app or user picks them): each note at note://{id}.
// - A prompt (the user picks it): summarize_notes.
//
// Two lifetimes matter here (unchanged from step 01):
// - The handler (`mcpHandler`) is created once, when the Worker starts. It holds
//   no request data, so sharing it between requests is safe.
// - The McpServer is built fresh by `createServer` for every request, so no
//   request can ever see another request's state.
// And the notes live in KV (the NOTES binding), never in this module's memory,
// because any copy of the Worker may answer the next call.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerNotePrompts } from "./notes/prompts";
import { registerNoteResources } from "./notes/resources";
import { noteUri } from "./notes/schemas";
import { registerNoteTools } from "./notes/tools";

const SERVER_NAME = "learn-mcp-step-03";
const SERVER_VERSION = "0.3.0";

// Called once per request by the handler: build a new server and register
// everything on it. The factory gets no `env` argument, so we read the binding
// from `cloudflare:workers`. That is a handle to the shared KV namespace, not
// data, so nothing is kept between requests.
function createServer(): McpServer {
  // `subscribe: true` lets a client ask, on subscriptions/listen, to hear when one
  // note's resource changes (notifications/resources/updated). Without it the
  // handler drops `resourceSubscriptions` from the listen filter, and the
  // resourceUpdated notice sent on delete would never reach anyone.
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { resources: { subscribe: true, listChanged: true } } },
  );
  registerNoteTools(server, env.NOTES, { onNotesChanged: notifyNotesChanged });
  registerNoteResources(server, env.NOTES);
  registerNotePrompts(server);
  return server;
}

// Created once at module level: it keeps no request data, only the factory.
const mcpHandler = createMcpHandler(() => createServer(), { route: "/mcp" });

// Tell clients with an open subscriptions/listen stream that the note list
// changed (and, for a deleted note, that its resource changed). The handler's
// notify controls publish on an in-process bus: only streams open on this same
// copy of the Worker hear it. That is enough for this step (see NOTES.md);
// clients that miss it still get fresh lists, because the list is never cached.
function notifyNotesChanged(change: { kind: "created" | "deleted"; id: string }): void {
  mcpHandler.notify.resourcesChanged();
  if (change.kind === "deleted") mcpHandler.notify.resourceUpdated(noteUri(change.id));
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    // A plain health check for the root, so a browser visit shows the server is up.
    if (pathname === "/") {
      return Response.json({ service: SERVER_NAME, status: "ok", mcpEndpoint: "/mcp" });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
