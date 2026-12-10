// What each person may do, and what each client app must have been granted.
//
// Two separate checks guard every MCP call:
// - The OAuth **scope** says what the user let this AI app do (for example
//   "read sales data" but not "list members"). It lives in the access token.
// - The **role** says what this person may do inside their company (member or
//   admin). It lives in D1 and is looked up on every request, so a demotion or
//   removal takes effect on the very next call.
// A call goes ahead only when both allow it (book lesson 18.7).
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc } from "better-auth/plugins/organization/access";

// The organization plugin's own statements (organization, member, invitation,
// team, ac) are kept so its built-in endpoints still check permissions, and we
// add ours: who may read the company's sales data, and who may list its members.
// Step 5's sales tools only read; writes arrive in step 6 with their own action.
export const statements = {
  ...defaultStatements,
  sales: ["read"],
  member: ["create", "update", "delete", "list"],
} as const;

export const ac = createAccessControl(statements);

// A member may read their company's sales data. The company always comes from
// their verified identity, so they can never read another company's.
export const memberRole = ac.newRole({
  ...memberAc.statements,
  sales: ["read"],
});

// An admin has everything a member has, plus managing and listing members.
export const adminRole = ac.newRole({
  ...adminAc.statements,
  sales: ["read"],
  member: ["create", "update", "delete", "list"],
});

// Only two roles. The organization plugin normally adds "owner"; we set
// creatorRole to "admin" in auth.ts, so nobody is ever given a third role.
export const roles = { member: memberRole, admin: adminRole } as const;
export type RoleName = keyof typeof roles;

export function isRoleName(value: string): value is RoleName {
  return value === "member" || value === "admin";
}

/** A permission request, such as { sales: ["read"] }. */
export type Permission = { [K in keyof typeof statements]?: Array<(typeof statements)[K][number]> };

/** Whether this role grants the permission. Pure, so it is easy to test. */
export function roleAllows(role: RoleName, permission: Permission): boolean {
  return roles[role].authorize(permission).success;
}

// --- OAuth scopes ----------------------------------------------------------------

export const SCOPES = {
  salesRead: "sales:read",
  membersRead: "members:read",
} as const;
export type AppScope = (typeof SCOPES)[keyof typeof SCOPES];

/** The scopes this server understands, in the order the consent page lists them. */
export const APP_SCOPES: readonly AppScope[] = [SCOPES.salesRead, SCOPES.membersRead];

/** Plain-English labels for the consent page. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Know who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected until you disconnect it",
  [SCOPES.salesRead]: "Read your company's sales data (customers, products and orders)",
  [SCOPES.membersRead]: "List the members of your company (admins only)",
};

// --- What each tool, resource and prompt needs --------------------------------------

export interface Access {
  scope: AppScope | null;
  permission: Permission | null;
}

/** One entry per tool. A tool missing here is refused, so a new tool can't skip the checks. */
export const TOOL_ACCESS: Record<string, Access> = {
  describe_schema: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  answer_business_question: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  compare_designs: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  list_company_members: { scope: SCOPES.membersRead, permission: { member: ["list"] } },
};
