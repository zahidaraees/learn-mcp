// A company's life (book lesson 18.14): an admin invites and removes members
// through MCP tools, and the invitee accepts on a signed-in page, only with a
// VERIFIED email that matches. D1 only, so no Neon database is needed.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { InviteMemberOutput } from "../../src/members/tools";
import { addToCompany, connectAs, firstText, getAccessToken, ORIGIN, signUp, workerFetch, type TestUser } from "../helpers";

async function markVerified(user: TestUser): Promise<void> {
  // Stands in for an email-verification step this server doesn't have (see TENANCY.md).
  await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?1').bind(user.id).run();
}

function accept(user: TestUser, invitationId: string, origin: string | null = ORIGIN): Promise<Response> {
  return workerFetch("/accept-invitation", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: user.cookie, ...(origin && { origin }) },
    body: JSON.stringify({ invitationId }),
  });
}

async function role(userId: string, orgId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare('SELECT "role" AS role FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

describe("invite_member", () => {
  it("is refused to a member with a clear 403", async () => {
    const owner = await signUp("inv-owner");
    const member = await signUp("inv-member");
    await addToCompany(member.id, owner.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(member, owner.personalOrgId));
    const result = await client.callTool({ name: "invite_member", arguments: { email: "someone@example.com" } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("403 Forbidden");
    await client.close();
  });

  it("lets an admin invite into their OWN company only, and returns the same pending invitation on a repeat", async () => {
    const owner = await signUp("inv-admin");
    const client = await connectAs(await getAccessToken(owner));
    const email = `Invitee-${crypto.randomUUID().slice(0, 8)}@Example.com`;

    const first = InviteMemberOutput.parse((await client.callTool({ name: "invite_member", arguments: { email, role: "admin" } })).structuredContent);
    expect(first).toMatchObject({ email: email.toLowerCase(), role: "admin", alreadyInvited: false });
    expect(first.acceptUrl).toContain(`/accept-invitation?id=${first.invitationId}`);

    const again = InviteMemberOutput.parse((await client.callTool({ name: "invite_member", arguments: { email } })).structuredContent);
    expect(again).toMatchObject({ invitationId: first.invitationId, alreadyInvited: true });

    const row = await env.AUTH_DB.prepare('SELECT "organizationId" AS org, "inviterId" AS inviter FROM "invitation" WHERE "id" = ?1')
      .bind(first.invitationId)
      .first<{ org: string; inviter: string }>();
    expect(row).toEqual({ org: owner.personalOrgId, inviter: owner.id });
    await client.close();
  });

  it("says so when the person is already a member", async () => {
    const owner = await signUp("inv-already");
    const member = await signUp("inv-already-m");
    await addToCompany(member.id, owner.personalOrgId, "member");
    const client = await connectAs(await getAccessToken(owner));
    const result = await client.callTool({ name: "invite_member", arguments: { email: member.email } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("already a member");
    await client.close();
  });
});

describe("accepting an invitation", () => {
  async function invite(owner: TestUser, email: string, inviteRole: "member" | "admin" = "member") {
    const client = await connectAs(await getAccessToken(owner));
    const out = InviteMemberOutput.parse((await client.callTool({ name: "invite_member", arguments: { email, role: inviteRole } })).structuredContent);
    await client.close();
    return out;
  }

  it("is refused for an unverified email, even when it matches, then works once verified", async () => {
    const owner = await signUp("acc-owner");
    const invitee = await signUp("acc-invitee");
    const { invitationId } = await invite(owner, invitee.email, "admin");

    const unverified = await accept(invitee, invitationId);
    expect(unverified.status).toBe(403);
    expect(await unverified.text()).toMatch(/isn't verified/);
    expect(await role(invitee.id, owner.personalOrgId)).toBeNull();

    // Better Auth's own endpoint refuses too (requireEmailVerificationOnInvitation).
    const direct = await workerFetch("/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: invitee.cookie },
      body: JSON.stringify({ invitationId }),
    });
    expect(direct.status).toBeGreaterThanOrEqual(400);
    expect(await role(invitee.id, owner.personalOrgId)).toBeNull();

    await markVerified(invitee);
    const verified = await accept(invitee, invitationId);
    expect(verified.status, await verified.clone().text()).toBe(200);
    expect(await role(invitee.id, owner.personalOrgId)).toBe("admin");

    // They can now connect as that company, and only by choosing it.
    const client = await connectAs(await getAccessToken(invitee, owner.personalOrgId));
    expect((await client.callTool({ name: "list_company_members", arguments: {} })).isError).toBeFalsy();
    await client.close();
  });

  it("is refused for a verified account whose email doesn't match, with the same message as a made-up ID", async () => {
    const owner = await signUp("acc-owner2");
    const other = await signUp("acc-other");
    await markVerified(other);
    const { invitationId } = await invite(owner, "someone-else@example.com");

    const wrongPerson = await accept(other, invitationId);
    const madeUp = await accept(other, "no-such-invitation");
    expect(wrongPerson.status).toBe(403);
    expect(madeUp.status).toBe(403);
    expect(await wrongPerson.json()).toEqual(await madeUp.json());
    expect(await role(other.id, owner.personalOrgId)).toBeNull();
  });

  it("is refused from another site (no matching Origin) and when signed out", async () => {
    const owner = await signUp("acc-owner3");
    const invitee = await signUp("acc-invitee3");
    await markVerified(invitee);
    const { invitationId } = await invite(owner, invitee.email);

    expect((await accept(invitee, invitationId, "https://evil.example")).status).toBe(403);
    const signedOut = await workerFetch("/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invitationId }),
    });
    expect(signedOut.status).toBe(401);
    expect(await role(invitee.id, owner.personalOrgId)).toBeNull();
  });

  it("shows the page only to a signed-in user", async () => {
    const page = await workerFetch("/accept-invitation?id=x");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Sign in first");
  });
});

describe("remove_member", () => {
  it("removes a member, whose still-valid token is refused on their next call", async () => {
    const owner = await signUp("rm-owner");
    const leaver = await signUp("rm-leaver");
    await addToCompany(leaver.id, owner.personalOrgId, "member");
    const leaverClient = await connectAs(await getAccessToken(leaver, owner.personalOrgId));
    expect((await leaverClient.callTool({ name: "list_my_companies", arguments: {} })).isError).toBeFalsy();

    const admin = await connectAs(await getAccessToken(owner));
    const removed = await admin.callTool({ name: "remove_member", arguments: { email: leaver.email } });
    expect(removed.isError, firstText(removed)).toBeFalsy();
    expect(await role(leaver.id, owner.personalOrgId)).toBeNull();

    await expect(leaverClient.callTool({ name: "list_my_companies", arguments: {} })).rejects.toThrow();
    // Their own company is untouched.
    expect(await role(leaver.id, leaver.personalOrgId)).toBe("admin");
    await leaverClient.close().catch(() => {});
    await admin.close();
  });

  it("can't remove anyone from another company: same answer as for an unknown address", async () => {
    const a = await signUp("rm-a");
    const b = await signUp("rm-b");
    const client = await connectAs(await getAccessToken(a));
    const theirs = await client.callTool({ name: "remove_member", arguments: { email: b.email } });
    const nobody = await client.callTool({ name: "remove_member", arguments: { email: "nobody-at-all@example.com" } });
    expect(theirs.isError).toBe(true);
    expect(firstText(theirs).replace(b.email, "<email>")).toBe(firstText(nobody).replace("nobody-at-all@example.com", "<email>"));
    expect(await role(b.id, b.personalOrgId)).toBe("admin");
    await client.close();
  });

  it("won't let an admin remove themselves", async () => {
    const owner = await signUp("rm-self");
    const client = await connectAs(await getAccessToken(owner));
    const result = await client.callTool({ name: "remove_member", arguments: { email: owner.email } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("can't remove yourself");
    expect(await role(owner.id, owner.personalOrgId)).toBe("admin");
    await client.close();
  });
});
