// These tests run inside the Workers runtime (workerd) via @cloudflare/vitest-plugin.
// They talk to the Worker through the official MCP client, pinned to the
// 2026-07-28 protocol, so each call is a real stateless MCP request to /mcp.
import { exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

const MCP_URL = new URL("http://localhost/mcp");

// Send the client's HTTP requests straight to our Worker's fetch handler, not the network.
// A Request built in code has no Host header (a real HTTP request always does), and the
// handler rejects requests without one, so add it as a real client would.
function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const headers = new Headers(request.headers);
  headers.set("host", new URL(request.url).host);
  return exports.default.fetch(new Request(request, { headers }));
}

async function connectClient(): Promise<Client> {
  const client = new Client(
    { name: "step-01-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: workerFetch }));
  return client;
}

function firstText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const block = (result.content as Array<{ type: string; text?: string }>)[0];
  return block?.type === "text" ? (block.text ?? "") : "";
}

describe("learn-mcp-step-01", () => {
  it("lists greet and get_time", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
    await client.close();
  });

  it("greets by name", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "greet", arguments: { name: "Ayesha" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom's MCP server.",
    });
    await client.close();
  });

  it("returns the time in a given IANA time zone", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "get_time", arguments: { timezone: "Asia/Karachi" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ timezone: "Asia/Karachi" });
    await client.close();
  });

  it("returns a clear, recoverable error for an unknown time zone", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "get_time", arguments: { timezone: "Mars/Base" } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("IANA");
    await client.close();
  });

  it("keeps no state between requests: 20 concurrent greet calls each get their own name", async () => {
    const client = await connectClient();
    const names = Array.from({ length: 20 }, (_, i) => `user-${i}`);

    // All 20 calls are in flight at once, against the same Worker isolate.
    const results = await Promise.all(
      names.map((name) => client.callTool({ name: "greet", arguments: { name } })),
    );

    results.forEach((result, i) => {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        greeting: `Hello, ${names[i]}! Welcome to Stockroom's MCP server.`,
      });
    });
    await client.close();
  });

  it("answers a health check at / and 404 elsewhere", async () => {
    const health = await workerFetch("http://localhost/");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", mcpEndpoint: "/mcp" });

    const missing = await workerFetch("http://localhost/nope");
    expect(missing.status).toBe(404);
  });
});
