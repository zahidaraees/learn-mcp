// The member tools, all admin-only:
// - list_company_members (step 04): who is in the company;
// - invite_member and remove_member (step 07): a company's life (book lesson 18.14).
//
// invite_member and remove_member write through Better Auth's DATABASE ADAPTER,
// not through the organization plugin's HTTP endpoints: those expect a signed-in
// browser session, and an MCP call carries the connector's OAuth token instead.
// So these tools check the caller's admin role themselves (toolAccessError, on
// every call, against D1 as it is now) and always use the company from the
// verified token, never one from the input.
//
// list_company_members: the admin-only tool that shows a role check at work.
//
// Every user can see this tool in the list; hiding it would not protect it,
// because anyone who knows the name can call it. What protects it is the check
// at the top of the handler, run on every call against the role in D1 right
// now (practice question 4). A member gets a clear 403-style tool error.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Auth } from "../auth/auth";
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

export interface MemberToolDeps {
  identity: Identity;
  db: D1Database;
  /** The request's Better Auth instance; its database adapter writes invitations and removes members. */
  auth: Auth;
  /** The Worker's public origin, for the invitation link. */
  baseUrl: string;
}

export function registerMemberTools(server: McpServer, deps: MemberToolDeps): void {
  const { identity, db } = deps;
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

  registerInviteAndRemove(server, deps);
}

// --- invite_member and remove_member (step 07) --------------------------------------------------

const Email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "email must be 254 characters or fewer")
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "email must be a valid email address")
  .describe("The person's email address.");

export const InviteMemberInput = z.strictObject({
  email: Email,
  role: z.enum(["member", "admin"]).default("member").describe('The role they get when they accept: "member" (the default) or "admin".'),
});

export const InviteMemberOutput = z.object({
  invitationId: z.string().describe("The invitation's ID."),
  email: z.string().describe("Who it is for. Only a signed-in user with this VERIFIED email can accept it."),
  role: z.enum(["member", "admin"]),
  expiresAt: z.string().describe("When the invitation stops working (ISO 8601, UTC)."),
  acceptUrl: z.string().describe("The link the invitee opens, signed in, to accept. This server sends no email: give the link to the user to pass on."),
  alreadyInvited: z.boolean().describe("True if a pending invitation already existed and was returned instead of a new one."),
});

export const RemoveMemberInput = z.strictObject({ email: Email });

export const RemoveMemberOutput = z.object({
  email: z.string(),
  removed: z.literal(true),
});

const INVITATION_DAYS = 7;

interface UserRecord {
  id: string;
  email: string;
}
interface MemberRecord {
  id: string;
  role: string;
}
interface InvitationRecord {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date | string;
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function unexpected(tool: string, identity: Identity, error: unknown): CallToolResult {
  const errorId = randomUUID();
  console.error(JSON.stringify({ tool, errorId, orgId: identity.orgId, userId: identity.userId, name: (error as Error)?.name }));
  return toolError(`That couldn't be done just now. Try again in a moment. (Error ID ${errorId})`);
}

function registerInviteAndRemove(server: McpServer, deps: MemberToolDeps): void {
  const { identity, auth, baseUrl } = deps;

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone by email to join the user's own company, as a member or an admin. Returns a link the invitee opens " +
        "while signed in to accept; this server sends no email, so give the link to the user to pass on. Only a signed-in " +
        "account whose VERIFIED email matches can accept. Only company admins may use it; for anyone else it returns a " +
        "403 Forbidden error, so explain that instead of retrying.",
      inputSchema: InviteMemberInput,
      outputSchema: InviteMemberOutput,
      // Adds an invitation and overwrites nothing. A second identical call returns the same pending invitation.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }): Promise<CallToolResult> => {
      const denied = toolAccessError(identity, "invite_member");
      if (denied) return denied;
      try {
        const { adapter } = await auth.$context;
        const orgId = identity.orgId; // from the verified token, never from the input

        const user = await adapter.findOne<UserRecord>({ model: "user", where: [{ field: "email", value: email }] });
        if (user) {
          const existing = await adapter.findOne<MemberRecord>({
            model: "member",
            where: [
              { field: "organizationId", value: orgId },
              { field: "userId", value: user.id },
            ],
          });
          if (existing) return toolError(`${email} is already a member of this company. Nothing to do.`);
        }

        const acceptUrl = (id: string) => `${baseUrl.replace(/\/+$/, "")}/accept-invitation?id=${encodeURIComponent(id)}`;
        const now = new Date();
        const pending = (
          await adapter.findMany<InvitationRecord>({
            model: "invitation",
            where: [
              { field: "organizationId", value: orgId },
              { field: "email", value: email },
              { field: "status", value: "pending" },
            ],
          })
        ).find((inv) => new Date(inv.expiresAt) > now);
        if (pending) {
          const out = {
            invitationId: pending.id,
            email,
            role: pending.role === "admin" ? ("admin" as const) : ("member" as const),
            expiresAt: new Date(pending.expiresAt).toISOString(),
            acceptUrl: acceptUrl(pending.id),
            alreadyInvited: true,
          };
          return {
            content: [{ type: "text", text: `${email} already has a pending invitation (as ${out.role}). Their link: ${out.acceptUrl}` }],
            structuredContent: out,
          };
        }

        const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
        const created = await adapter.create<InvitationRecord & Record<string, unknown>>({
          model: "invitation",
          data: { organizationId: orgId, email, role, status: "pending", expiresAt, createdAt: now, inviterId: identity.userId },
        });
        const out = {
          invitationId: created.id,
          email,
          role,
          expiresAt: expiresAt.toISOString(),
          acceptUrl: acceptUrl(created.id),
          alreadyInvited: false,
        };
        return {
          content: [
            {
              type: "text",
              text:
                `Invited ${email} as ${role}. This server sends no email: give them this link to open while signed in ` +
                `(with that email, verified): ${out.acceptUrl}. It expires in ${INVITATION_DAYS} days.`,
            },
          ],
          structuredContent: out,
        };
      } catch (error) {
        return unexpected("invite_member", identity, error);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person, by email, from the user's own company. They lose access on their very next request, even with a " +
        "token that hasn't expired. You can't remove yourself. Confirm with the user before calling it, because it can't be " +
        "undone except by inviting them again. Only company admins may use it; for anyone else it returns a 403 Forbidden error.",
      inputSchema: RemoveMemberInput,
      outputSchema: RemoveMemberOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }): Promise<CallToolResult> => {
      const denied = toolAccessError(identity, "remove_member");
      if (denied) return denied;
      try {
        const { adapter } = await auth.$context;
        const orgId = identity.orgId;

        const user = await adapter.findOne<UserRecord>({ model: "user", where: [{ field: "email", value: email }] });
        // The same message whether the account doesn't exist or isn't in this company: it says nothing about other companies.
        const notMember = toolError(`${email} isn't a member of this company. Check the address with list_company_members.`);
        if (!user) return notMember;
        if (user.id === identity.userId) {
          return toolError("You can't remove yourself. Ask another admin of this company to do it.");
        }
        const member = await adapter.findOne<MemberRecord>({
          model: "member",
          where: [
            { field: "organizationId", value: orgId },
            { field: "userId", value: user.id },
          ],
        });
        if (!member) return notMember;

        // Scoped by BOTH the membership ID and the company, so this can only ever delete a row of the caller's company.
        await adapter.delete({
          model: "member",
          where: [
            { field: "id", value: member.id },
            { field: "organizationId", value: orgId },
          ],
        });
        return {
          content: [{ type: "text", text: `Removed ${email} from this company. Their next request will be refused.` }],
          structuredContent: { email, removed: true as const },
        };
      } catch (error) {
        return unexpected("remove_member", identity, error);
      }
    },
  );
}
