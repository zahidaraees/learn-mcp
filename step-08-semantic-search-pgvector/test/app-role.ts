// The connector role's connection string for the TEST branch, shared by
// vitest.config.ts (which binds it to the Worker under test as HYPERDRIVE) and
// test/global-setup.ts (which sets that password on the test branch).
//
// The password is derived from TEST_DATABASE_URL, so both sides agree on it
// without passing it around, and it is different for every developer's test
// branch. It is used only on the throwaway step-07-test branch.
import { createHash } from "node:crypto";

export const APP_ROLE = "step06_app";

export function appRolePassword(ownerUrl: string): string {
  return createHash("sha256").update(`${ownerUrl}#${APP_ROLE}#test-only`).digest("base64url");
}

/** True for a postgres:// or postgresql:// URL (a placeholder left in .dev.vars is not). */
export function isPostgresUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    return /^postgres(ql)?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}

/**
 * An owner URL with the owner swapped for step06_app: what the Worker under test
 * connects as. `passwordSeed` is TEST_DATABASE_URL for BOTH test databases, so
 * the role has one password even if both databases share a Postgres cluster
 * (roles are per cluster, not per database).
 */
export function appRoleUrl(ownerUrl: string, passwordSeed: string = ownerUrl): string {
  if (!isPostgresUrl(ownerUrl)) return "";
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = appRolePassword(passwordSeed);
  return url.toString();
}
