// The tenant router's decisions (src/tenant/router.ts), without a database:
// which binding each tenants row means, and that every doubtful case fails
// closed instead of falling back to the shared database.
import { describe, expect, it } from "vitest";
import { DatabaseNotConfiguredError } from "../../src/db/tenant";
import { bindingFor, chooseRoute, createTenantData, SHARED_BINDING, TenantRouteError } from "../../src/tenant/router";

const shared = { connectionString: "postgresql://shared.invalid/db" };
const enterprise = { connectionString: "postgresql://enterprise.invalid/db" };

describe("chooseRoute", () => {
  it("puts a company with no tenants row on the shared tier", () => {
    expect(chooseRoute(undefined)).toEqual({ tier: "shared", binding: SHARED_BINDING });
  });

  it("puts a shared row on the shared tier, whatever its binding column says", () => {
    expect(chooseRoute({ tier: "shared", database_binding: null })).toEqual({ tier: "shared", binding: "HYPERDRIVE" });
  });

  it("sends a dedicated company to its own binding", () => {
    expect(chooseRoute({ tier: "dedicated", database_binding: "HYPERDRIVE_ENTERPRISE" })).toEqual({
      tier: "dedicated",
      binding: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("refuses a dedicated row with no binding, a binding of another kind, or the shared binding", () => {
    for (const database_binding of [null, "", "AUTH_DB", "TENANT_KV", "HYPERDRIVE", "hyperdrive_enterprise", "HYPERDRIVE_X;DROP"]) {
      expect(() => chooseRoute({ tier: "dedicated", database_binding }), String(database_binding)).toThrow(TenantRouteError);
    }
  });

  it("refuses an unknown tier rather than guessing", () => {
    expect(() => chooseRoute({ tier: "premium", database_binding: null })).toThrow(TenantRouteError);
  });
});

describe("bindingFor", () => {
  const bindings = { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE: enterprise, AUTH_DB: {} };

  it("returns the shared or the dedicated binding", () => {
    expect(bindingFor({ tier: "shared", binding: "HYPERDRIVE" }, bindings)).toBe(shared);
    expect(bindingFor({ tier: "dedicated", binding: "HYPERDRIVE_ENTERPRISE" }, bindings)).toBe(enterprise);
  });

  it("fails closed when a dedicated company's binding isn't on this Worker: never the shared database instead", () => {
    expect(() => bindingFor({ tier: "dedicated", binding: "HYPERDRIVE_MISSING" }, bindings)).toThrow(TenantRouteError);
  });
});

describe("createTenantData", () => {
  it("explains a missing shared binding instead of running anything", async () => {
    const data = createTenantData({}, "orgA");
    await expect(data.route()).rejects.toBeInstanceOf(DatabaseNotConfiguredError);
    await expect(data.run(async () => "never")).rejects.toBeInstanceOf(DatabaseNotConfiguredError);
  });
});
