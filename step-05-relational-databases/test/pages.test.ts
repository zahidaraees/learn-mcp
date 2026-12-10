// The sign-in pages and the admin's /account page.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { findRole } from "../src/auth/identity";
import { addToCompany, signUp, uniqueEmail, workerFetch } from "./helpers";

async function setActive(cookie: string, organizationId: string): Promise<string> {
  const response = await workerFetch("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ organizationId }),
  });
  expect(response.status).toBe(200);
  const extra = response.headers.getSetCookie().map((c) => c.split(";")[0]);
  return [cookie, ...extra].join("; ");
}

function addMember(cookie: string, email: string, origin = "http://localhost", organizationId?: string): Promise<Response> {
  return workerFetch("/account/add-member", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ email, organizationId }),
  });
}

describe("sign-in pages", () => {
  it("serves /sign-in with a strict CSP that forbids framing and inline scripts", async () => {
    const response = await workerFetch("/sign-in");
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain('<script src="/auth-pages.js">');
  });

  it("sends a visitor without a session from /consent or /choose-company back to /sign-in, keeping the query", async () => {
    for (const page of ["/consent", "/choose-company"]) {
      const response = await workerFetch(`${page}?client_id=x&sig=y`);
      expect(response.status, page).toBe(302);
      expect(response.headers.get("location")).toBe("/sign-in?client_id=x&sig=y");
    }
  });

  it("escapes names on the pages, so a user called <script> can't inject markup", async () => {
    const email = uniqueEmail("xss");
    const signUpResponse = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "<script>alert(1)</script>", email, password: "correct-horse-battery" }),
    });
    const cookie = signUpResponse.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const page = await workerFetch("/choose-company", { headers: { cookie } });
    const html = await page.text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("/account: adding a member", () => {
  it("lets an admin add an existing user to their company as a member", async () => {
    const admin = await signUp("acct-admin");
    const newcomer = await signUp("acct-new");
    const cookie = await setActive(admin.cookie, admin.personalOrgId);

    const response = await addMember(cookie, newcomer.email);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await findRole(env.AUTH_DB, newcomer.id, admin.personalOrgId)).toBe("member");

    // The admin's account page now lists them.
    const page = await (await workerFetch("/account", { headers: { cookie } })).text();
    expect(page).toContain(newcomer.email);
  });

  it("refuses a member who tries to add someone", async () => {
    const admin = await signUp("acct-admin2");
    const member = await signUp("acct-member");
    const target = await signUp("acct-target");
    await addToCompany(member.id, admin.personalOrgId, "member");
    const cookie = await setActive(member.cookie, admin.personalOrgId);

    const response = await addMember(cookie, target.email);
    expect(response.status).toBe(403);
    expect(await findRole(env.AUTH_DB, target.id, admin.personalOrgId)).toBeNull();
  });

  it("refuses a request from another site, even with the admin's cookie", async () => {
    const admin = await signUp("acct-admin3");
    const target = await signUp("acct-target2");
    const cookie = await setActive(admin.cookie, admin.personalOrgId);

    const response = await addMember(cookie, target.email, "https://evil.example");
    expect(response.status).toBe(403);
    expect(await findRole(env.AUTH_DB, target.id, admin.personalOrgId)).toBeNull();
  });

  it("explains when no account uses that email, and when the person is already a member", async () => {
    const admin = await signUp("acct-admin4");
    const cookie = await setActive(admin.cookie, admin.personalOrgId);

    const missing = await addMember(cookie, "nobody-has-this@example.com");
    expect(missing.status).toBe(404);

    const self = await addMember(cookie, admin.email);
    expect(self.status).toBe(409);
  });

  it("refuses an admin who names a company they don't administer", async () => {
    const admin = await signUp("acct-admin5");
    const victim = await signUp("acct-victim");
    const target = await signUp("acct-target3");
    const cookie = await setActive(admin.cookie, admin.personalOrgId);

    const response = await addMember(cookie, target.email, "http://localhost", victim.personalOrgId);
    expect(response.status).toBe(403);
    expect(await findRole(env.AUTH_DB, target.id, victim.personalOrgId)).toBeNull();
  });

  it("requires a session", async () => {
    const response = await addMember("", "someone@example.com");
    expect(response.status).toBe(401);
  });
});
