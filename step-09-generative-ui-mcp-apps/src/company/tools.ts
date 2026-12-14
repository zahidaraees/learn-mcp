// The company tools (step 07):
// - list_my_companies       the caller's own companies; switching means reconnecting
// - get_company_settings    the company's settings (any member)
// - update_company_settings change them (admins only)
//
// None takes a company or user ID. The company is the one the verified token
// speaks for, resolved once per request by the tenant module. No tool changes
// which company a token speaks for: to work in another company, the user
// reconnects and picks it (practice question 4).
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { toolAccessError } from "../auth/guard";
import { DatabaseNotConfiguredError } from "../db/tenant";
import type { Tenant } from "../tenant/context";
import { TenantRouteError, type TenantData } from "../tenant/router";
import {
  GetCompanySettingsInput,
  GetCompanySettingsOutput,
  readSettings,
  UpdateCompanySettingsInput,
  UpdateCompanySettingsOutput,
  updateSettings,
} from "./settings";

// strictObject, as the step 06 inputs: an extra argument (say, a company ID) is refused, not ignored.
export const ListMyCompaniesInput = z.strictObject({});

export const ListMyCompaniesOutput = z.object({
  companies: z
    .array(
      z.object({
        name: z.string().describe("The company's name."),
        role: z.enum(["member", "admin"]).describe("The user's role in that company."),
        current: z.boolean().describe("True for the company this connection speaks for."),
      }),
    )
    .describe("Every company the user belongs to, by name."),
  currentTier: z
    .enum(["shared", "dedicated", "unknown"])
    .describe("Where the current company's data lives: the shared database, its own dedicated database, or unknown if it couldn't be checked."),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export interface CompanyToolDeps {
  tenant: Tenant;
  data: TenantData;
  authDb: D1Database;
  kv: KVNamespace | undefined;
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** A recoverable message for problems the user can act on; a generic one with an error ID otherwise. */
function failure(tool: string, tenant: Tenant, error: unknown): CallToolResult {
  if (error instanceof DatabaseNotConfiguredError) {
    return errorResult("The company database isn't connected on this server yet. Tell the user to ask the server's owner to set up Hyperdrive.");
  }
  if (error instanceof TenantRouteError) {
    return errorResult(`This company's database can't be reached right now (${error.message}). Ask the server's owner to check its configuration.`);
  }
  const errorId = randomUUID();
  // Who, which tool and which request; never row values or the database's message text.
  console.error(
    JSON.stringify({ tool, errorId, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, name: (error as Error)?.name }),
  );
  return errorResult(`That couldn't be done just now. Try again in a moment. (Error ID ${errorId})`);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function registerCompanyTools(server: McpServer, deps: CompanyToolDeps): void {
  const { tenant, data, authDb, kv } = deps;

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the user belongs to, with their role in each, and mark the one this connection speaks for. " +
        "A connection speaks for exactly one company, chosen when the user connected. To work in another company, the user " +
        "must disconnect and reconnect this server and pick that company; no tool can switch companies.",
      inputSchema: ListMyCompaniesInput,
      outputSchema: ListMyCompaniesOutput,
      annotations: READ_ONLY,
    },
    async (): Promise<CallToolResult> => {
      const denied = toolAccessError(tenant, "list_my_companies");
      if (denied) return denied;
      try {
        // Only the caller's own memberships, by the verified user ID.
        const { results } = await authDb
          .prepare(
            'SELECT o."id" AS id, o."name" AS name, m."role" AS role FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" ' +
              'WHERE m."userId" = ?1 ORDER BY o."name"',
          )
          .bind(tenant.userId)
          .all<{ id: string; name: string; role: string }>();
        const companies = results.map((r) => ({
          name: r.name,
          role: r.role.includes("admin") ? ("admin" as const) : ("member" as const),
          current: r.id === tenant.orgId,
        }));
        // The tier is a nice-to-have here: if Neon can't be reached, say "unknown" rather than fail.
        const currentTier = await data.route().then((r) => r.tier, () => "unknown" as const);
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`).join("\n");
        const others = companies.length > 1 ? "\nTo work in another company, disconnect and reconnect this server and choose it." : "";
        return {
          content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines}${others}` }],
          structuredContent: { companies, currentTier },
        };
      } catch (error) {
        return failure("list_my_companies", tenant, error);
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the settings of the user's own company (the one this connection speaks for): its currency, the month its fiscal " +
        "year starts, and the order total that counts as a large sale. Use them to format money and to answer questions " +
        "about the fiscal year. Any member may read them.",
      inputSchema: GetCompanySettingsInput,
      outputSchema: GetCompanySettingsOutput,
      annotations: READ_ONLY,
    },
    async (): Promise<CallToolResult> => {
      const denied = toolAccessError(tenant, "get_company_settings");
      if (denied) return denied;
      try {
        const { settings, isDefault } = await readSettings(data, kv, tenant);
        const text =
          `Currency ${settings.currency}; fiscal year starts in ${MONTHS[settings.fiscalYearStartMonth - 1]}; ` +
          `orders of ${settings.currency} ${settings.salesThreshold.toLocaleString("en-US")} or more count as large.` +
          (isDefault ? " (These are the defaults: no admin has changed them yet.)" : "");
        return { content: [{ type: "text", text }], structuredContent: { settings, isDefault } };
      } catch (error) {
        return failure("get_company_settings", tenant, error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or more settings of the user's own company: currency, fiscal year start month, or the large-sale threshold. " +
        "Send only the settings to change. Only company admins may use it; for anyone else it returns a 403 Forbidden error, " +
        "so explain that to the user instead of retrying. Confirm the new values with the user before calling it.",
      inputSchema: UpdateCompanySettingsInput,
      outputSchema: UpdateCompanySettingsOutput,
      // It overwrites the previous values, so it is destructive; the same call twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (changes): Promise<CallToolResult> => {
      const denied = toolAccessError(tenant, "update_company_settings");
      if (denied) return denied;
      if (changes.currency === undefined && changes.fiscalYearStartMonth === undefined && changes.salesThreshold === undefined) {
        return errorResult("Nothing to change: send at least one of currency, fiscalYearStartMonth or salesThreshold.");
      }
      try {
        const result = await updateSettings(data, kv, tenant, changes);
        const s = result.settings;
        return {
          content: [
            {
              type: "text",
              text: `Updated ${result.changed.join(", ")}. Now: currency ${s.currency}, fiscal year starts in ${MONTHS[s.fiscalYearStartMonth - 1]}, large sale from ${s.salesThreshold.toLocaleString("en-US")}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return failure("update_company_settings", tenant, error);
      }
    },
  );
}
