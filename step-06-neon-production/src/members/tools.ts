// list_company_members: the admin-only tool that shows a role check at work.
//
// Every user can see this tool in the list; hiding it would not protect it,
// because anyone who knows the name can call it. What protects it is the check
// at the top of the handler, run on every call against the role in D1 right
// now (practice question 4). A member gets a clear 403-style tool error.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { toolAccessError } from "../auth/guard";
import type { Identity } from "../auth/identity";

export const ListCompanyMembersInput = z.object({
  limit: z
    .number()
    .int()
    .min(1, "limit must be at least 1")
    .max(100, "limit must be 100 or fewer")
    .default(50)
    .describe("How many members to return, from 1 to 100. Defaults to 50."),
});

export const CompanyMember = z.object({
  name: z.string().describe("The person's name."),
  email: z.string().describe("The person's email address."),
  role: z.enum(["member", "admin"]).describe('Their role in the company: "member" or "admin".'),
  joinedAt: z.string().describe("When they joined the company, in ISO 8601 (UTC)."),
});

export const ListCompanyMembersOutput = z.object({
  members: z.array(CompanyMember).describe("The company's members, admins first, then by email."),
  total: z.number().int().describe("How many members the company has in all."),
});

interface MemberRow {
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

export function registerMemberTools(server: McpServer, db: D1Database, identity: Identity): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's own company (the one they chose when they connected), with each person's role " +
        "(member or admin) and when they joined. Only company admins may use it; for anyone else it returns a " +
        "403 Forbidden error, so explain that to the user instead of retrying. It never shows other companies.",
      inputSchema: ListCompanyMembersInput,
      outputSchema: ListCompanyMembersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit }): Promise<CallToolResult> => {
      const denied = toolAccessError(identity, "list_company_members");
      if (denied) return denied;

      try {
        // The company comes from the verified identity, never from the model.
        const [page, count] = await db.batch([
          db
            .prepare(
              'SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS createdAt ' +
                'FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 ' +
                "ORDER BY (CASE WHEN m.\"role\" LIKE '%admin%' THEN 0 ELSE 1 END), u.\"email\" LIMIT ?2",
            )
            .bind(identity.orgId, limit),
          db.prepare('SELECT COUNT(*) AS total FROM "member" WHERE "organizationId" = ?1').bind(identity.orgId),
        ]);
        const rows = (page?.results ?? []) as MemberRow[];
        const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? rows.length);
        const members = rows.map((row) => ({
          name: row.name,
          email: row.email,
          role: row.role.includes("admin") ? ("admin" as const) : ("member" as const),
          joinedAt: new Date(row.createdAt).toISOString(),
        }));
        const more = total > members.length ? ` Showing the first ${members.length}; raise limit to see more.` : "";
        const lines = members.map((m) => `- ${m.name} <${m.email}> (${m.role}, joined ${m.joinedAt})`).join("\n");
        return {
          content: [{ type: "text", text: `Your company has ${total} member(s).${more}\n${lines}` }],
          structuredContent: { members, total },
        };
      } catch (error) {
        const errorId = randomUUID();
        console.error(JSON.stringify({ tool: "list_company_members", errorId, error: String(error) }));
        return {
          isError: true,
          content: [{ type: "text", text: `The member list couldn't be read. Try again in a moment. (Error ID ${errorId})` }],
        };
      }
    },
  );
}
