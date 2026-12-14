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
// add ours: who may read and record the company's sales data, and who may list
// its members. Recording an order is its own action ("create"), so a later step
// can take it away from a role without touching reads.
export const statements = {
  ...defaultStatements,
  sales: ["read", "create"],
  member: ["create", "update", "delete", "list"],
  // Step 07: the company's own settings (currency, fiscal year, sales threshold).
  settings: ["read", "update"],
  // Step 08: the company's sales policy documents (searched by meaning).
  policies: ["read", "update"],
} as const;

export const ac = createAccessControl(statements);

// A member may read their company's sales data and record new orders (Stockroom's
// sales reps do). The company always comes from their verified identity, so they
// can never read or write another company's.
export const memberRole = ac.newRole({
  ...memberAc.statements,
  sales: ["read", "create"],
  settings: ["read"],
  policies: ["read"],
});

// An admin has everything a member has, plus managing and listing members.
export const adminRole = ac.newRole({
  ...adminAc.statements,
  sales: ["read", "create"],
  member: ["create", "update", "delete", "list"],
  settings: ["read", "update"],
  policies: ["read", "update"],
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
  salesWrite: "sales:write",
  membersRead: "members:read",
  // Step 07: change the company's settings and its members (admins only).
  companyManage: "company:manage",
} as const;
export type AppScope = (typeof SCOPES)[keyof typeof SCOPES];

/** The scopes this server understands, in the order the consent page lists them. */
export const APP_SCOPES: readonly AppScope[] = [SCOPES.salesRead, SCOPES.salesWrite, SCOPES.membersRead, SCOPES.companyManage];

/** Plain-English labels for the consent page. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Know who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected until you disconnect it",
  [SCOPES.salesRead]: "Read your company's sales data (customers, products and orders)",
  [SCOPES.salesWrite]: "Record new sales orders for your company",
  [SCOPES.membersRead]: "List the members of your company (admins only)",
  [SCOPES.companyManage]: "Change your company's settings, invite and remove members (admins only)",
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
  list_orders: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  get_order: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  list_customers: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  list_products: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  get_sales_summary: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  create_order: { scope: SCOPES.salesWrite, permission: { sales: ["create"] } },
  list_company_members: { scope: SCOPES.membersRead, permission: { member: ["list"] } },
  // Step 07: company tools.
  // list_my_companies only shows the caller their OWN memberships, so any signed-in
  // member may call it, with no extra scope.
  list_my_companies: { scope: null, permission: null },
  get_company_settings: { scope: SCOPES.salesRead, permission: { settings: ["read"] } },
  update_company_settings: { scope: SCOPES.companyManage, permission: { settings: ["update"] } },
  invite_member: { scope: SCOPES.companyManage, permission: { member: ["create"] } },
  remove_member: { scope: SCOPES.companyManage, permission: { member: ["delete"] } },
  // Step 08: search by meaning. Reading policies and products is part of reading the
  // company's sales data; changing a policy document is an admin's job.
  search_sales_policy: { scope: SCOPES.salesRead, permission: { policies: ["read"] } },
  find_products: { scope: SCOPES.salesRead, permission: { sales: ["read"] } },
  add_policy_document: { scope: SCOPES.companyManage, permission: { policies: ["update"] } },
  // Step 09: the order form only reads, but it exists to record an order, so it needs
  // exactly what create_order needs. A connection that can't record orders never sees it open.
  open_order_form: { scope: SCOPES.salesWrite, permission: { sales: ["create"] } },
};
