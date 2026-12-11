// Tenant-scoped names (src/tenant/keys.ts): every KV key, Durable Object name and
// background message starts from the verified company, and nothing a caller
// types can make one company's name look like another's. No database needed.
import { describe, expect, it } from "vitest";
import { parseEnvelope, TenantNameError, tenantKey, tenantObjectName, toEnvelope } from "../../src/tenant/keys";

const a = { orgId: "orgA", userId: "user1", requestId: "req-1" };
const b = { orgId: "orgB", userId: "user1", requestId: "req-2" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(a, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(a, "cache", "top_customers", "25")).toBe("org:orgA:cache:top_customers:25");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("refuses a part that could splice in another company's prefix", () => {
    // "settings:org:orgB" would otherwise read as a key inside another namespace.
    expect(() => tenantKey(a, "x:org:orgB")).toThrow(TenantNameError);
    expect(() => tenantKey(a, "")).toThrow(TenantNameError);
    expect(() => tenantKey(a, "has space")).toThrow(TenantNameError);
  });

  it("fails closed without a valid company, instead of building a key every company shares", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(TenantNameError);
    expect(() => tenantKey({ orgId: "a:b" }, "settings")).toThrow(TenantNameError);
    expect(() => tenantKey(a)).toThrow(TenantNameError);
  });
});

describe("tenantObjectName", () => {
  it("names one object per person per company by default", () => {
    expect(tenantObjectName(a)).toBe("org:orgA:user:user1");
  });

  it("gives the same person in two companies two different objects", () => {
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
  });

  it("names one object for a whole company when asked", () => {
    expect(tenantObjectName(a, "company")).toBe("org:orgA");
  });

  it("refuses a missing user for a per-user object", () => {
    expect(() => tenantObjectName({ orgId: "orgA", userId: "" })).toThrow(TenantNameError);
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, the user and the request, from the tenant context", () => {
    expect(toEnvelope(a)).toEqual({ orgId: "orgA", userId: "user1", requestId: "req-1" });
  });

  it("round-trips through a message body", () => {
    expect(parseEnvelope(JSON.parse(JSON.stringify(toEnvelope(b))))).toEqual(toEnvelope(b));
  });

  it("refuses a message without a complete, valid envelope", () => {
    expect(() => parseEnvelope({ orgId: "orgA", userId: "user1" })).toThrow();
    expect(() => parseEnvelope({ orgId: "", userId: "user1", requestId: "r" })).toThrow();
    expect(() => parseEnvelope({ orgId: "org:B", userId: "user1", requestId: "r" })).toThrow();
    expect(() => parseEnvelope(null)).toThrow();
  });
});
