// The small HTML pages of the sign-in flow, and the admin's /account page.
//
// Better Auth has no hosted sign-in screens: it redirects the browser to pages
// we name in auth.ts and expects them to call its endpoints. The redirect adds a
// *signed* copy of the OAuth request to the page's query string. Each page posts
// that string back unchanged as `oauth_query`, and Better Auth checks the
// signature, so a page can't change which app or redirect URL is being approved.
//
// - /sign-in          sign in or create an account (email and password)
// - /choose-company   pick the company this connection is for (becomes `org_id`)
// - /consent          approve or deny the scopes the AI app asked for
// - /account          see your companies; admins add, promote and remove members
// - /accept-invitation accept an invitation made by invite_member (step 07): only
//                     signed in, and only if your VERIFIED email matches it
//
// Every value from the database or the URL is HTML-escaped. The pages send a
// strict Content-Security-Policy, and refuse to be framed (frame-ancestors
// 'none'), so another site can't trick a user into clicking "Allow".
import type { Auth, AuthEnv } from "./auth";
import { PAGES } from "./auth";
import { findRole } from "./identity";
import { APP_SCOPES, roleAllows, SCOPE_LABELS, type RoleName } from "./permissions";

export const PAGES_SCRIPT_PATH = "/auth-pages.js";
const ADD_MEMBER_PATH = "/account/add-member";

type Session = NonNullable<Awaited<ReturnType<Auth["api"]["getSession"]>>>;

/** Handles the page routes. Returns null for any other path. */
export async function handlePages(request: Request, auth: Auth, env: AuthEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === PAGES_SCRIPT_PATH && request.method === "GET") {
    return new Response(PAGES_SCRIPT, {
      headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (pathname === ADD_MEMBER_PATH && request.method === "POST") {
    return addMember(request, auth, env);
  }
  if (pathname === PAGES.acceptInvitation && request.method === "POST") {
    return acceptInvitation(request, auth, env);
  }
  if (request.method !== "GET") return null;

  switch (pathname) {
    case PAGES.signIn:
      return html("Sign in to Stockroom", signInBody(url.searchParams.has("sig")));
    case PAGES.chooseCompany: {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return redirect(`${PAGES.signIn}${url.search}`);
      return html("Choose a company", await chooseCompanyBody(env.AUTH_DB, session));
    }
    case PAGES.consent: {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return redirect(`${PAGES.signIn}${url.search}`);
      return html("Allow access?", await consentBody(env.AUTH_DB, session, url.searchParams));
    }
    case PAGES.account: {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return redirect(PAGES.signIn);
      return html("Your account", await accountBody(env.AUTH_DB, session));
    }
    case PAGES.acceptInvitation: {
      const session = await auth.api.getSession({ headers: request.headers });
      return html("Join a company", await invitationBody(env.AUTH_DB, session, url.searchParams.get("id") ?? ""));
    }
    default:
      return null;
  }
}

// --- Page bodies ----------------------------------------------------------------------

function signInBody(inOAuthFlow: boolean): string {
  const lead = inOAuthFlow
    ? "An AI app wants to connect to your Stockroom sales data. Sign in first."
    : "Sign in to manage your companies and members.";
  return `
  <h1>Stockroom</h1>
  <p class="lead">${lead}</p>
  <form id="auth-form" data-page="sign-in" novalidate>
    <label class="name-field" hidden>Your name <input name="name" autocomplete="name" maxlength="100"></label>
    <label>Email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128"></label>
    <button type="submit" class="primary" id="submit">Sign in</button>
  </form>
  <p class="muted"><button type="button" class="link" id="toggle-mode">New here? Create an account</button></p>
  <p id="error" role="alert" hidden></p>`;
}

interface CompanyRow {
  id: string;
  name: string;
  role: string;
}

async function listCompanies(db: D1Database, userId: string): Promise<CompanyRow[]> {
  const { results } = await db
    .prepare(
      'SELECT o."id" AS id, o."name" AS name, m."role" AS role FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ?1 ORDER BY o."name"',
    )
    .bind(userId)
    .all<CompanyRow>();
  return results;
}

async function chooseCompanyBody(db: D1Database, session: Session): Promise<string> {
  const companies = await listCompanies(db, session.user.id);
  if (companies.length === 0) {
    return `<h1>No company</h1><p>Your account doesn't belong to any company yet, so it can't be connected.</p>`;
  }
  const active = activeOrgId(session);
  const options = companies
    .map(
      (c, i) => `
      <label class="choice">
        <input type="radio" name="organizationId" value="${esc(c.id)}" ${c.id === active || (!active && i === 0) ? "checked" : ""}>
        <span><strong>${esc(c.name)}</strong> <span class="badge">${esc(c.role)}</span></span>
      </label>`,
    )
    .join("");
  return `
  <h1>Which company?</h1>
  <p class="lead">Signed in as ${esc(session.user.email)}. This connection will only see the sales data of the company you choose.</p>
  <form id="company-form" data-page="choose-company">${options}
    <button type="submit" class="primary">Continue</button>
  </form>
  <p id="error" role="alert" hidden></p>`;
}

async function consentBody(db: D1Database, session: Session, params: URLSearchParams): Promise<string> {
  const clientId = params.get("client_id") ?? "";
  const client = await db
    .prepare('SELECT "name" AS name FROM "oauthClient" WHERE "clientId" = ?1')
    .bind(clientId)
    .first<{ name: string | null }>();
  const appName = client?.name || "An AI app";
  const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);
  const orgId = activeOrgId(session);
  const company = orgId
    ? await db.prepare('SELECT "name" AS name FROM "organization" WHERE "id" = ?1').bind(orgId).first<{ name: string }>()
    : null;

  // The app's name is whatever it registered, so also show where approval will
  // send the browser: a look-alike name can't fake its redirect address.
  let returnHost = "";
  try {
    returnHost = new URL(params.get("redirect_uri") ?? "").host;
  } catch {
    returnHost = "";
  }

  const items = scopes.map((s) => `<li>${esc(SCOPE_LABELS[s] ?? s)}</li>`).join("");
  const unknownHint = APP_SCOPES.some((s) => scopes.includes(s))
    ? ""
    : `<p class="muted">This app didn't ask for any Stockroom scopes, so it won't be able to use the sales tools.</p>`;
  return `
  <h1>Allow ${esc(appName)}?</h1>
  <p class="lead"><strong>${esc(appName)}</strong> (${esc(clientId)}) wants to act for <strong>${esc(session.user.email)}</strong>
  in <strong>${esc(company?.name ?? "your company")}</strong>. It will be able to:</p>
  <ul class="scopes">${items}</ul>${unknownHint}
  ${returnHost ? `<p class="muted">If you allow it, you'll be sent back to <strong>${esc(returnHost)}</strong>.</p>` : ""}
  <p class="muted">What you can actually do still depends on your role in the company. You can disconnect the app at any time from its connector settings.</p>
  <div class="row" data-page="consent">
    <button type="button" class="primary" id="allow">Allow</button>
    <button type="button" id="deny">Deny</button>
  </div>
  <p id="error" role="alert" hidden></p>`;
}

interface MemberRow {
  id: string;
  role: string;
  name: string;
  email: string;
  userId: string;
}

async function accountBody(db: D1Database, session: Session): Promise<string> {
  const companies = await listCompanies(db, session.user.id);
  const active = activeOrgId(session) ?? companies[0]?.id ?? null;
  const activeCompany = companies.find((c) => c.id === active) ?? null;
  const role: RoleName | null = activeCompany ? await findRole(db, session.user.id, activeCompany.id) : null;

  const switcher = companies
    .map(
      (c) => `<option value="${esc(c.id)}" ${c.id === activeCompany?.id ? "selected" : ""}>${esc(c.name)} (${esc(c.role)})</option>`,
    )
    .join("");

  let membersSection = "";
  if (activeCompany && role && roleAllows(role, { member: ["list"] })) {
    const { results } = await db
      .prepare(
        'SELECT m."id" AS id, m."role" AS role, m."userId" AS userId, u."name" AS name, u."email" AS email FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 ORDER BY u."email"',
      )
      .bind(activeCompany.id)
      .all<MemberRow>();
    const rows = results
      .map((m) => {
        const self = m.userId === session.user.id;
        const toggle = m.role.includes("admin") ? "member" : "admin";
        const actions = self
          ? `<span class="muted">you</span>`
          : `<button type="button" class="small" data-action="set-role" data-member="${esc(m.id)}" data-role="${toggle}">Make ${toggle}</button>
             <button type="button" class="small" data-action="remove" data-member="${esc(m.id)}">Remove</button>`;
        return `<tr><td>${esc(m.name)}<br><span class="muted">${esc(m.email)}</span></td><td><span class="badge">${esc(m.role)}</span></td><td class="actions">${actions}</td></tr>`;
      })
      .join("");
    membersSection = `
    <h2>Members of ${esc(activeCompany.name)}</h2>
    <table data-org="${esc(activeCompany.id)}"><thead><tr><th>Person</th><th>Role</th><th></th></tr></thead><tbody>${rows}</tbody></table>
    <form id="add-member-form" data-page="account">
      <label>Add an existing user by email <input name="email" type="email" required maxlength="254" placeholder="colleague@example.com"></label>
      <button type="submit" class="primary">Add as member</button>
    </form>
    <p class="muted">They must have created an account first (by connecting the server, or at ${esc(PAGES.signIn)}).
    Role changes and removals take effect on their very next tool call.</p>`;
  } else if (activeCompany) {
    membersSection = `<p class="muted">You're a member of ${esc(activeCompany.name)}. Only admins can see and manage its members.</p>`;
  }

  return `
  <h1>Your account</h1>
  <p class="lead">Signed in as <strong>${esc(session.user.email)}</strong>.</p>
  <label>Company <select id="company-switcher">${switcher}</select></label>
  ${membersSection}
  <p id="error" role="alert" hidden></p>
  <p><button type="button" id="sign-out">Sign out</button></p>`;
}

// --- Add a member (admin only) -----------------------------------------------------------

async function addMember(request: Request, auth: Auth, env: AuthEnv): Promise<Response> {
  // Only our own pages may call this: a cross-site form can't forge the Origin.
  const origin = request.headers.get("origin");
  if (origin !== new URL(env.BETTER_AUTH_URL).origin) return jsonError(403, "Requests must come from this site's own pages.");

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return jsonError(401, "Sign in first.");

  let email: string;
  let requestedOrg: string | null = null;
  try {
    const body = (await request.json()) as { email?: unknown; organizationId?: unknown };
    if (typeof body.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(body.email) || body.email.length > 254) throw new Error();
    email = body.email.trim().toLowerCase();
    if (typeof body.organizationId === "string" && body.organizationId.length <= 128) requestedOrg = body.organizationId;
  } catch {
    return jsonError(400, "Send a valid email address.");
  }

  // The company shown on the page, or else the session's active one. Naming a
  // company grants nothing: the role check below is what decides.
  const orgId = requestedOrg ?? activeOrgId(session);
  if (!orgId) return jsonError(400, "Choose a company first.");
  // The role check is ours, against D1, at the moment of the change.
  const role = await findRole(env.AUTH_DB, session.user.id, orgId);
  if (!role || !roleAllows(role, { member: ["create"] })) {
    return jsonError(403, "Only an admin of this company can add members.");
  }

  const user = await env.AUTH_DB.prepare('SELECT "id" AS id FROM "user" WHERE "email" = ?1')
    .bind(email)
    .first<{ id: string }>();
  if (!user) return jsonError(404, "No account uses that email yet. Ask them to create one first.");

  try {
    // Server-side call: Better Auth doesn't check permissions here, which is
    // why we checked the caller's role above.
    await auth.api.addMember({ body: { userId: user.id, organizationId: orgId, role: "member" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already a member/i.test(message)) return jsonError(409, "That person is already a member of this company.");
    console.error(JSON.stringify({ route: ADD_MEMBER_PATH, error: message }));
    return jsonError(500, "Couldn't add the member. Try again in a moment.");
  }
  return Response.json({ ok: true });
}

// --- Accept an invitation (step 07) ------------------------------------------------------------

interface InvitationView {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string | number;
  companyName: string;
}

async function findInvitation(db: D1Database, id: string): Promise<InvitationView | null> {
  if (!id || id.length > 128) return null;
  return db
    .prepare(
      'SELECT i."id" AS id, i."email" AS email, i."role" AS role, i."status" AS status, i."expiresAt" AS expiresAt, o."name" AS companyName ' +
        'FROM "invitation" i JOIN "organization" o ON o."id" = i."organizationId" WHERE i."id" = ?1',
    )
    .bind(id)
    .first<InvitationView>();
}

/**
 * Why this signed-in user can't accept this invitation, or null if they can.
 * The same checks run in acceptInvitation below, and Better Auth runs its own
 * (requireEmailVerificationOnInvitation in auth.ts) when it adds the member.
 */
function invitationProblem(invitation: InvitationView | null, session: Session): string | null {
  // One message for "no such invitation" and "not yours", so a guessed ID tells nothing.
  const notYours = "This invitation doesn't exist, or isn't for the account you're signed in with.";
  if (!invitation) return notYours;
  if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) return notYours;
  if (invitation.status !== "pending") return "This invitation has already been used or cancelled.";
  if (new Date(invitation.expiresAt).getTime() <= Date.now()) return "This invitation has expired. Ask an admin of the company for a new one.";
  if (!session.user.emailVerified) {
    return (
      "Your email address isn't verified, so this invitation can't be accepted yet. This server sends no email, so " +
      "it can't verify it for you: ask the company's admin or the server's owner."
    );
  }
  return null;
}

async function invitationBody(db: D1Database, session: Session | null, id: string): Promise<string> {
  if (!session) {
    return `<h1>Join a company</h1>
  <p class="lead">Sign in first, with the email address the invitation was sent to, then open this link again.</p>
  <p><a href="${PAGES.signIn}">Sign in</a></p>`;
  }
  const invitation = await findInvitation(db, id);
  const problem = invitationProblem(invitation, session);
  if (problem || !invitation) {
    return `<h1>Join a company</h1><p class="lead">Signed in as ${esc(session.user.email)}.</p><p>${esc(problem ?? "")}</p>`;
  }
  return `
  <h1>Join ${esc(invitation.companyName)}?</h1>
  <p class="lead">Signed in as <strong>${esc(session.user.email)}</strong>. You've been invited to join
  <strong>${esc(invitation.companyName)}</strong> as <span class="badge">${esc(invitation.role ?? "member")}</span>.</p>
  <p class="muted">Afterwards, connect the server again in Claude or ChatGPT and choose this company to work in it.</p>
  <div class="row" data-page="accept-invitation" data-invitation="${esc(invitation.id)}">
    <button type="button" class="primary" id="accept-invitation">Accept</button>
  </div>
  <p id="error" role="alert" hidden></p>`;
}

async function acceptInvitation(request: Request, auth: Auth, env: AuthEnv): Promise<Response> {
  // Only our own pages may call this: a cross-site form can't forge the Origin.
  const origin = request.headers.get("origin");
  if (origin !== new URL(env.BETTER_AUTH_URL).origin) return jsonError(403, "Requests must come from this site's own pages.");

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return jsonError(401, "Sign in first, with the email address the invitation was sent to.");

  let invitationId: string;
  try {
    const body = (await request.json()) as { invitationId?: unknown };
    if (typeof body.invitationId !== "string" || body.invitationId.length === 0 || body.invitationId.length > 128) throw new Error();
    invitationId = body.invitationId;
  } catch {
    return jsonError(400, "Send the invitation's ID.");
  }

  const problem = invitationProblem(await findInvitation(env.AUTH_DB, invitationId), session);
  if (problem) return jsonError(403, problem);

  try {
    // Better Auth adds the member with the invited role and marks the invitation
    // accepted, after checking again: recipient, verified email, status, expiry.
    await auth.api.acceptInvitation({ body: { invitationId }, headers: request.headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already a member/i.test(message)) return jsonError(409, "You're already a member of this company.");
    console.error(JSON.stringify({ route: PAGES.acceptInvitation, error: message }));
    return jsonError(403, "This invitation couldn't be accepted. Ask an admin of the company for a new one.");
  }
  return Response.json({ ok: true, url: PAGES.account });
}

// --- Helpers --------------------------------------------------------------------------------

function activeOrgId(session: Session): string | null {
  const value = (session.session as Record<string, unknown>).activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function jsonError(status: number, message: string): Response {
  return Response.json({ message }, { status });
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
}

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

function html(title: string, body: string): Response {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --accent: #2f6f4f; --line: #8884; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 30rem; margin: 3rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.6rem; margin-bottom: .25rem; } h2 { font-size: 1.15rem; margin-top: 2rem; }
  .lead { margin-top: 0; } .muted { opacity: .7; font-size: .9rem; }
  label { display: block; margin: .9rem 0; font-weight: 600; }
  input[type=email], input[type=password], input:not([type]), select { display: block; width: 100%; box-sizing: border-box; margin-top: .3rem; padding: .55rem .6rem; font: inherit; border: 1px solid var(--line); border-radius: 6px; }
  button { font: inherit; padding: .5rem 1rem; border-radius: 6px; border: 1px solid var(--line); background: none; cursor: pointer; }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.link { border: 0; padding: 0; text-decoration: underline; color: inherit; }
  button.small { padding: .2rem .5rem; font-size: .85rem; }
  .choice { display: flex; gap: .6rem; align-items: center; font-weight: 400; padding: .6rem; border: 1px solid var(--line); border-radius: 6px; }
  .badge { font-size: .8rem; padding: .05rem .45rem; border-radius: 99px; border: 1px solid var(--line); }
  .row { display: flex; gap: .75rem; } .scopes li { margin: .2rem 0; }
  table { width: 100%; border-collapse: collapse; } td, th { text-align: left; padding: .45rem .3rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  .actions { white-space: nowrap; text-align: right; }
  #error { color: #c0392b; }
</style></head>
<body>${body}
<script src="${PAGES_SCRIPT_PATH}"></script>
</body></html>`;
  return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
}

// The pages' browser script, served from our own origin so the CSP can forbid
// inline scripts. It only calls same-origin endpoints.
const PAGES_SCRIPT = `"use strict";
(function () {
  // The signed OAuth request from the URL, posted back unchanged. Empty when the
  // page was opened directly rather than by an AI app's sign-in.
  var oauthQuery = location.search.length > 1 ? location.search.slice(1) : "";
  var errorBox = document.getElementById("error");

  function showError(message) {
    if (!errorBox) return alert(message);
    errorBox.textContent = message;
    errorBox.hidden = false;
  }
  async function post(path, body) {
    var response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    var data = {};
    try { data = await response.json(); } catch (e) { /* empty body */ }
    if (!response.ok) throw new Error(data.message || data.error_description || ("Request failed (" + response.status + ")"));
    return data || {};
  }
  function follow(data, fallback) {
    location.href = data && data.url ? data.url : fallback;
  }
  function withOAuth(body) {
    if (oauthQuery) body.oauth_query = oauthQuery;
    return body;
  }
  function guard(fn) {
    return function (event) {
      if (event) event.preventDefault();
      fn(event).catch(function (e) { showError(e.message); });
    };
  }

  // /sign-in
  var authForm = document.getElementById("auth-form");
  if (authForm) {
    var signUp = false;
    var toggle = document.getElementById("toggle-mode");
    toggle.addEventListener("click", function () {
      signUp = !signUp;
      authForm.querySelector(".name-field").hidden = !signUp;
      authForm.password.autocomplete = signUp ? "new-password" : "current-password";
      document.getElementById("submit").textContent = signUp ? "Create account" : "Sign in";
      toggle.textContent = signUp ? "Have an account? Sign in" : "New here? Create an account";
    });
    authForm.addEventListener("submit", guard(async function () {
      var f = authForm;
      var body = { email: f.email.value.trim(), password: f.password.value };
      if (signUp) body.name = f.name.value.trim() || body.email;
      var data = await post(signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", withOAuth(body));
      follow(data.redirect ? data : null, "${PAGES.account}");
    }));
  }

  // /choose-company
  var companyForm = document.getElementById("company-form");
  if (companyForm) {
    companyForm.addEventListener("submit", guard(async function () {
      var chosen = companyForm.querySelector("input[name=organizationId]:checked");
      if (!chosen) throw new Error("Choose a company.");
      await post("/api/auth/organization/set-active", { organizationId: chosen.value });
      follow(await post("/api/auth/oauth2/continue", withOAuth({ postLogin: true })), "${PAGES.account}");
    }));
  }

  // /consent
  var allow = document.getElementById("allow");
  if (allow) {
    var decide = function (accept) {
      return guard(async function () {
        follow(await post("/api/auth/oauth2/consent", withOAuth({ accept: accept })), "${PAGES.account}");
      });
    };
    allow.addEventListener("click", decide(true));
    document.getElementById("deny").addEventListener("click", decide(false));
  }

  // /accept-invitation
  var acceptButton = document.getElementById("accept-invitation");
  if (acceptButton) {
    acceptButton.addEventListener("click", guard(async function () {
      var box = document.querySelector("[data-invitation]");
      follow(await post("${PAGES.acceptInvitation}", { invitationId: box.getAttribute("data-invitation") }), "${PAGES.account}");
    }));
  }

  // /account
  var switcher = document.getElementById("company-switcher");
  if (switcher) {
    switcher.addEventListener("change", guard(async function () {
      await post("/api/auth/organization/set-active", { organizationId: switcher.value });
      location.reload();
    }));
    document.getElementById("sign-out").addEventListener("click", guard(async function () {
      await post("/api/auth/sign-out", {});
      location.href = "${PAGES.signIn}";
    }));
  }
  var addForm = document.getElementById("add-member-form");
  if (addForm) {
    addForm.addEventListener("submit", guard(async function () {
      var table = document.querySelector("table[data-org]");
      await post("${ADD_MEMBER_PATH}", { email: addForm.email.value.trim(), organizationId: table ? table.getAttribute("data-org") : undefined });
      location.reload();
    }));
  }
  var table = document.querySelector("table[data-org]");
  if (table) {
    var orgId = table.getAttribute("data-org");
    table.addEventListener("click", guard(async function (event) {
      var button = event.target.closest("button[data-action]");
      if (!button) return;
      var memberId = button.getAttribute("data-member");
      if (button.getAttribute("data-action") === "remove") {
        if (!confirm("Remove this person from the company?")) return;
        await post("/api/auth/organization/remove-member", { memberIdOrEmail: memberId, organizationId: orgId });
      } else {
        await post("/api/auth/organization/update-member-role", { memberId: memberId, role: button.getAttribute("data-role"), organizationId: orgId });
      }
      location.reload();
    }));
  }
})();
`;
