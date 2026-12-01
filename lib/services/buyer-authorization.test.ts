import { describe, expect, it } from "vitest";
import { canBuyerPerform, requireBuyerCapability, type BuyerAuthorizationContext } from "./buyer-authorization";

const now = new Date("2026-11-30T12:00:00.000Z");
const active: BuyerAuthorizationContext = {
  principalId: "principal_1",
  principalKind: "CUSTOMER",
  principalStatus: "ACTIVE",
  tenantId: "tenant_1",
  tenantStatus: "ACTIVE",
  membershipId: "membership_1",
  membershipTenantId: "tenant_1",
  membershipPrincipalId: "principal_1",
  membershipStatus: "ACTIVE",
  membershipRole: "BUYER_ADMIN",
  capabilities: ["CATALOGUE_READ", "CART_READ"],
  membershipExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
  membershipVersion: 1, tenantVersion: 1, principalVersion: 1, sessionId: "session_1",
};

describe("buyer capability authorization", () => {
  it("allows only an explicitly granted capability in an active matching scope", () => {
    expect(canBuyerPerform(active, "CATALOGUE_READ", now)).toBe(true);
    expect(canBuyerPerform(active, "PURCHASE_APPROVE", now)).toBe(false);
  });

  it("does not infer permissions from BUYER_ADMIN or BUYER_APPROVER role labels", () => {
    const approver = { ...active, membershipRole: "BUYER_APPROVER" as const, capabilities: [] };
    expect(canBuyerPerform(approver, "PURCHASE_APPROVE", now)).toBe(false);
  });

  it("rejects missing, inactive, mismatched, expired and non-customer contexts", () => {
    const invalid: BuyerAuthorizationContext[] = [
      { ...active, principalStatus: "SUSPENDED" },
      { ...active, principalKind: "SUPPLIER" },
      { ...active, tenantStatus: "PENDING" },
      { ...active, membershipStatus: "REVOKED" },
      { ...active, membershipTenantId: "other_tenant" },
      { ...active, membershipPrincipalId: "other_principal" },
      { ...active, membershipExpiresAt: new Date(now.getTime()) },
      { ...active, membershipExpiresAt: new Date("invalid") },
    ];
    for (const context of invalid) {
      expect(canBuyerPerform(context, "CART_READ", now)).toBe(false);
    }
    expect(canBuyerPerform(null, "CART_READ", now)).toBe(false);
    expect(canBuyerPerform(undefined, "CART_READ", now)).toBe(false);
  });

  it("throws a stable authorization error for denied actions", () => {
    expect(() => requireBuyerCapability(active, "PURCHASE_APPROVE", now))
      .toThrow("Buyer capability is not authorized");
  });
});
