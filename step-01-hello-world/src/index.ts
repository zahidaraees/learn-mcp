import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.tool(
    "greet",
    "Return a friendly greeting for the given name.",
    {
      name: z.string().min(1, "Name is required").describe("Person's name to greet"),
    },
    async ({ name }) => ({
      content: [
        {
          type: "text",
          text: `Hello, ${name}! Welcome to Stockroom's remote MCP server.`,
        },
      ],
    }),
  );

  server.tool(
    "get_time",
    "Return the current date and time, optionally formatted for an IANA timezone.",
    {
      timezone: z
        .string()
        .optional()
        .describe("Optional IANA timezone such as Asia/Karachi or UTC"),
    },
    async ({ timezone }) => {
      const now = new Date();
      let formatted: string;
      let usedTimezone = timezone ?? "UTC";

      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: usedTimezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        usedTimezone = "UTC";
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: "UTC",
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      }

      return {
        content: [
          {
            type: "text",
            text: `Current time (${usedTimezone}): ${formatted}`,
          },
        ],
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(
  async (_request, _env, _ctx) => createServer(),
  { route: "/mcp" },
);

export default {
  async fetch(
    request: Request,
    env: unknown,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return mcpHandler(request, env, ctx);
    }

    return new Response(
      JSON.stringify({
        service: "learn-mcp-step-01",
        status: "ok",
        mcpEndpoint: "/mcp",
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  },
} satisfies ExportedHandler;