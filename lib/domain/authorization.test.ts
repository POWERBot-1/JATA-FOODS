import { describe, expect, it } from "vitest";
import {
  AuthorizationDeniedError,
  canAccessBuyerRecord,
  hasStaffPermission,
  requireStaffPermission,
  type VerifiedStaffPrincipal,
} from "./authorization";

const principal = (overrides: Partial<VerifiedStaffPrincipal> = {}): VerifiedStaffPrincipal => ({
  subject: "staff_01",
  role: "OWNER",
  status: "ACTIVE",
  authenticated: true,
  mfaVerified: true,
  ...overrides,
});

describe("staff authorization policy", () => {
  it("allows an active MFA-verified owner to create quotes", () => {
    expect(hasStaffPermission(principal(), "quote:create")).toBe(true);
  });

  it("fails closed for missing, unauthenticated, inactive or non-MFA principals", () => {
    expect(hasStaffPermission(null, "quote:create")).toBe(false);
    expect(hasStaffPermission(principal({ authenticated: false }), "quote:create")).toBe(false);
    expect(hasStaffPermission(principal({ status: "PENDING" }), "quote:create")).toBe(false);
    expect(hasStaffPermission(principal({ status: "SUSPENDED" }), "quote:create")).toBe(false);
    expect(hasStaffPermission(principal({ mfaVerified: false }), "quote:create")).toBe(false);
  });

  it("limits each operational role to its explicit permission set", () => {
    expect(hasStaffPermission(principal({ role: "PROCUREMENT" }), "supplier:review")).toBe(true);
    expect(hasStaffPermission(principal({ role: "PROCUREMENT" }), "payment:reconcile")).toBe(false);
    expect(hasStaffPermission(principal({ role: "SUPPORT" }), "buyer:read")).toBe(true);
    expect(hasStaffPermission(principal({ role: "SUPPORT" }), "buyer:write")).toBe(false);
    expect(hasStaffPermission(principal({ role: "AUDITOR" }), "audit:read")).toBe(true);
    expect(hasStaffPermission(principal({ role: "AUDITOR" }), "inventory:write")).toBe(false);
  });

  it("does not grant payout or disbursement authority to any role", () => {
    const roles = ["OWNER", "SECURITY", "OPERATIONS", "PROCUREMENT", "FINANCE", "SUPPORT", "AUDITOR"] as const;
    for (const role of roles) {
      expect(hasStaffPermission(principal({ role }), "payment:reconcile")).toBe(
        role === "OWNER" || role === "FINANCE",
      );
    }
    // No payout permission exists in StaffPermission; disbursements require a separate dual-control workflow.
  });

  it("throws a generic denial without leaking authorization details", () => {
    expect(() => requireStaffPermission(principal({ role: "SUPPORT" }), "staff:manage"))
      .toThrow(AuthorizationDeniedError);
    expect(() => requireStaffPermission(null, "quote:create")).toThrow("Access denied");
  });
});

describe("buyer record scope policy", () => {
  it("denies a claimed buyer principal until customer identity is authoritative", () => {
    const buyer = principal({ subject: "buyer:buyer_123", role: "SUPPORT" });
    expect(canAccessBuyerRecord(buyer, "buyer_123", "buyer:read", "buyer_123")).toBe(false);
    expect(canAccessBuyerRecord(buyer, "buyer_456", "buyer:read", "buyer_123")).toBe(false);
    expect(canAccessBuyerRecord(buyer, "buyer_123", "buyer:write", "buyer_123")).toBe(false);
  });

  it("does not let buyer principals inherit staff write permissions", () => {
    const buyer = principal({ subject: "buyer:buyer_123", role: "OWNER" });
    expect(canAccessBuyerRecord(buyer, "buyer_123", "buyer:write", "buyer_123")).toBe(false);
  });
});
