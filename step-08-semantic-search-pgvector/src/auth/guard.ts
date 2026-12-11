// The per-call checks every tool, resource and prompt handler runs first.
// Both must pass: the scope the user granted to this AI app, and the role the
// user holds in their company right now (book lesson 18.7).
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Identity } from "./identity";
import { roleAllows, TOOL_ACCESS, type Access } from "./permissions";

export type AccessDecision =
  | { ok: true }
  | { ok: false; kind: "scope"; scope: string; message: string }
  | { ok: false; kind: "role"; message: string };

export function checkAccess(identity: Identity, access: Access, what: string): AccessDecision {
  if (access.scope && !identity.scopes.has(access.scope)) {
    return {
      ok: false,
      kind: "scope",
      scope: access.scope,
      message:
        `403 Forbidden (insufficient_scope): ${what} needs the "${access.scope}" scope, which this app wasn't granted. ` +
        `Reconnect the server and approve that permission.`,
    };
  }
  if (access.permission && !roleAllows(identity.role, access.permission)) {
    return {
      ok: false,
      kind: "role",
      message:
        `403 Forbidden: ${what} is only for company admins, and your role in this company is "${identity.role}". ` +
        `Ask an admin of your company if you need this.`,
    };
  }
  return { ok: true };
}

/**
 * For a tool handler: null when the call may go ahead, otherwise a tool error
 * the model can read and explain. A tool with no entry in TOOL_ACCESS is
 * refused, so a new tool can't be added without deciding who may call it.
 */
export function toolAccessError(identity: Identity, toolName: string): CallToolResult | null {
  const access = TOOL_ACCESS[toolName];
  if (!access) {
    return { isError: true, content: [{ type: "text", text: `403 Forbidden: ${toolName} has no access rule.` }] };
  }
  const decision = checkAccess(identity, access, toolName);
  if (decision.ok) return null;
  return { isError: true, content: [{ type: "text", text: decision.message }] };
}
