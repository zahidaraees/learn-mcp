// What every widget needs from the host, through the standard MCP Apps API only
// (@modelcontextprotocol/ext-apps/react): nothing Claude- or ChatGPT-specific.
//
// - useApp connects to the host over postMessage and resizes the frame to fit.
// - useHostStyles applies the host's theme variables and fonts (see theme.ts).
// - The tool result that opened the widget arrives as a notification; we keep
//   its structuredContent, checked against the shape the widget expects.
// - callTool goes back to OUR server through the host (app.callServerTool), with
//   the user's own connection. The widget never holds a token and never calls
//   /mcp itself, so every call meets the same scope, role and company checks.
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useState } from "react";

export interface ToolOutcome<T> {
  ok: boolean;
  data: T | null;
  /** The tool's own text: its summary, or its recoverable error message. */
  text: string;
}

/** Turns a tool result into data the widget can trust, or a readable error. */
export function readResult<T>(
  result: { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> },
  isShape: (value: unknown) => value is T,
): ToolOutcome<T> {
  const text = (result.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n").trim();
  if (result.isError) return { ok: false, data: null, text: text || "The tool reported an error." };
  if (!isShape(result.structuredContent)) return { ok: false, data: null, text: "The tool's answer didn't have the expected shape." };
  return { ok: true, data: result.structuredContent, text };
}

export function useWidget<T>(name: string, isShape: (value: unknown) => value is T) {
  const [initial, setInitial] = useState<ToolOutcome<T> | null>(null);
  const [input, setInput] = useState<Record<string, unknown> | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name: `stockroom-${name}`, version: "0.9.0" },
    capabilities: {},
    onAppCreated: (created: App) => {
      // The arguments the model called the tool with (for example list_orders' filters).
      created.ontoolinput = (params) => setInput((params.arguments as Record<string, unknown> | undefined) ?? {});
      created.ontoolresult = (result) => setInitial(readResult(result, isShape));
    },
  });
  useHostStyles(app, app?.getHostContext());

  /** Calls one of this server's tools through the host and checks the answer's shape. */
  const callTool = useCallback(
    async <R>(toolName: string, args: Record<string, unknown>, isResultShape: (value: unknown) => value is R): Promise<ToolOutcome<R>> => {
      if (!app) return { ok: false, data: null, text: "Not connected to the chat yet." };
      try {
        return readResult(await app.callServerTool({ name: toolName, arguments: args }), isResultShape);
      } catch {
        // The host refused or the connection dropped: say so, don't throw.
        return { ok: false, data: null, text: "The chat app couldn't reach the server. Try again." };
      }
    },
    [app],
  );

  return { app, isConnected, error, initial, input, callTool };
}

/** A small runtime check: is this an object with these keys? Enough to refuse a wrong payload. */
export function hasKeys(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && keys.every((k) => k in value);
}
