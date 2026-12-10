// The connector role's connection string for the TEST branch, shared by
// vitest.config.ts (which binds it to the Worker under test as HYPERDRIVE) and
// test/global-setup.ts (which sets that password on the test branch).
//
// The password is derived from TEST_DATABASE_URL, so both sides agree on it
// without passing it around, and it is different for every developer's test
// branch. It is used only on the throwaway step-06-test branch.
import { createHash } from "node:crypto";

export const APP_ROLE = "step06_app";

export function appRolePassword(ownerUrl: string): string {
  return createHash("sha256").update(`${ownerUrl}#${APP_ROLE}#test-only`).digest("base64url");
}

/** TEST_DATABASE_URL with the owner swapped for step06_app: what the Worker under test connects as. */
export function appRoleUrl(ownerUrl: string): string {
  if (!ownerUrl) return "";
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = appRolePassword(ownerUrl);
  return url.toString();
}
