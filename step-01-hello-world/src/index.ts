// Step 01: a minimal, stateless remote MCP server on Cloudflare Workers.
//
// Two lifetimes matter here:
// - The handler (`mcpHandler`) is created once, when the Worker starts. It holds
//   no request data, so sharing it between requests is safe.
// - The McpServer is built fresh by `createServer` for every request, so no
//   request can ever see another request's state.
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "0.1.0";

// Intl throws a RangeError for a time zone it doesn't know, which makes it a
// reliable check for IANA names such as "Asia/Karachi".
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1, "name must not be empty")
    .max(100, "name must be 100 characters or fewer")
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});

const greetOutput = z.object({
  greeting: z.string().describe("The greeting to show the user."),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .max(64)
    .refine(isValidTimeZone, {
      message: "timezone must be an IANA name such as \"Asia/Karachi\" or \"UTC\"",
    })
    .optional()
    .describe(
      "Optional IANA time zone name, for example \"Asia/Karachi\", \"Europe/London\" or \"UTC\". Defaults to UTC.",
    ),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone the time is given in."),
  iso: z.string().describe("The current instant in ISO 8601, in UTC."),
  formatted: z.string().describe("The current date and time, formatted for that time zone."),
});

// Called once per request by the handler: build a new server and register the tools.
function createServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name. Use this when the user asks you to say hello to, greet or welcome someone. Returns a short, friendly greeting.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, optionally in a given IANA time zone. Use this when the user asks what time or date it is, anywhere. Do not use it to greet anyone.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      // Not idempotent: the answer changes every second.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone: tz, iso: now.toISOString(), formatted };
      return {
        content: [{ type: "text", text: `It is ${formatted} (${tz}).` }],
        structuredContent: output,
      };
    },
  );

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
