// Step 02: a notes toolset for Stockroom's sales reps, stored in Workers KV.
//
// Two lifetimes matter here (unchanged from step 01):
// - The handler (`mcpHandler`) is created once, when the Worker starts. It holds
//   no request data, so sharing it between requests is safe.
// - The McpServer is built fresh by `createServer` for every request, so no
//   request can ever see another request's state.
// And one rule is new: the notes live in KV (the NOTES binding), never in this
// module's memory, because any copy of the Worker may answer the next call.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerNoteTools } from "./notes/tools";

const SERVER_NAME = "learn-mcp-step-02";
const SERVER_VERSION = "0.2.0";

// Called once per request by the handler: build a new server and register the tools.
// The factory gets no `env` argument, so we read the binding from `cloudflare:workers`.
// That is a handle to the shared KV namespace, not data, so nothing is kept between requests.
function createServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerNoteTools(server, env.NOTES);
  return server;
}

// Created once at module level: it keeps no request data, only the factory.
const mcpHandler = createMcpHandler(() => createServer(), { route: "/mcp" });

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
