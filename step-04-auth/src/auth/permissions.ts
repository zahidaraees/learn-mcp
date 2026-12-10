// What each person may do, and what each client app must have been granted.
//
// Two separate checks guard every MCP call:
// - The OAuth **scope** says what the user let this AI app do (for example
//   "read notes" but not "write notes"). It lives in the access token.
// - The **role** says what this person may do inside their company (member or
//   admin). It lives in D1 and is looked up on every request, so a demotion or
//   removal takes effect on the very next call.
// A call goes ahead only when both allow it (book lesson 18.7).
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc } from "better-auth/plugins/organization/access";

// The organization plugin's own statements (organization, member, invitation,
// team, ac) are kept so its built-in endpoints still check permissions, and we
// add ours: what may be done with notes, and who may list the company's members.
export const statements = {
  ...defaultStatements,
  note: ["read", "create", "delete"],
  member: ["create", "update", "delete", "list"],
} as const;

export const ac = createAccessControl(statements);

// A member may work with notes. Notes are always their own: the storage key is
// built from their verified identity, so "delete" can never reach someone else's.
export const memberRole = ac.newRole({
  ...memberAc.statements,
  note: ["read", "create", "delete"],
});

// An admin has everything a member has, plus managing and listing members.
export const adminRole = ac.newRole({
  ...adminAc.statements,
  note: ["read", "create", "delete"],
  member: ["create", "update", "delete", "list"],
});

// Only two roles. The organization plugin normally adds "owner"; we set
// creatorRole to "admin" in auth.ts, so nobody is ever given a third role.
export const roles = { member: memberRole, admin: adminRole } as const;
export type RoleName = keyof typeof roles;

export function isRoleName(value: string): value is RoleName {
  return value === "member" || value === "admin";
}

/** A permission request, such as { note: ["read"] }. */
export type Permission = { [K in keyof typeof statements]?: Array<(typeof statements)[K][number]> };

/** Whether this role grants the permission. Pure, so it is easy to test. */
export function roleAllows(role: RoleName, permission: Permission): boolean {
  return roles[role].authorize(permission).success;
}

// --- OAuth scopes ----------------------------------------------------------------

export const SCOPES = {
  notesRead: "notes:read",
  notesWrite: "notes:write",
  membersRead: "members:read",
} as const;
export type AppScope = (typeof SCOPES)[keyof typeof SCOPES];

/** The scopes this server understands, in the order the consent page lists them. */
export const APP_SCOPES: readonly AppScope[] = [SCOPES.notesRead, SCOPES.notesWrite, SCOPES.membersRead];

/** Plain-English labels for the consent page. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Know who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected until you disconnect it",
  [SCOPES.notesRead]: "Read your account notes",
  [SCOPES.notesWrite]: "Create and delete your account notes",
  [SCOPES.membersRead]: "List the members of your company (admins only)",
};

// --- What each tool, resource and prompt needs --------------------------------------

export interface Access {
  scope: AppScope | null;
  permission: Permission | null;
}

/** One entry per tool. A tool missing here is refused, so a new tool can't skip the checks. */
export const TOOL_ACCESS: Record<string, Access> = {
  list_notes: { scope: SCOPES.notesRead, permission: { note: ["read"] } },
  get_note: { scope: SCOPES.notesRead, permission: { note: ["read"] } },
  create_note: { scope: SCOPES.notesWrite, permission: { note: ["create"] } },
  delete_note: { scope: SCOPES.notesWrite, permission: { note: ["delete"] } },
  list_company_members: { scope: SCOPES.membersRead, permission: { member: ["list"] } },
};

/** Reading notes as resources (list, read, autocomplete) needs the same rights as get_note. */
export const RESOURCE_ACCESS: Access = { scope: SCOPES.notesRead, permission: { note: ["read"] } };

/** prompts/get only builds a message and reads no data, so it needs no scope. */
export const PROMPT_ACCESS: Access = { scope: null, permission: null };
