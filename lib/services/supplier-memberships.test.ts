import { describe, expect, it, vi } from "vitest";
import { approveSupplierMembership, hasSupplierCapability, loadSupplierMembershipContext, revokeSupplierMembership } from "./supplier-memberships";

const now = new Date("2026-11-30T12:00:00.000Z");
const mfa = new Date(now.getTime() - 60_000);
function setup(role: "OWNER" | "PROCUREMENT" = "OWNER") {
  const tx = {
    staffSession: { findUnique: vi.fn().mockResolvedValue({ staffUserId: "staff_1", mfaVerifiedAt: mfa, expiresAt: new Date(now.getTime()+60_000), revokedAt: null }) },
    staffUser: { findUnique: vi.fn().mockResolvedValue({ id: "staff_1", status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: new Date(now.getTime()-86_400_000), enabledAt: new Date(now.getTime()-86_400_000) } }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({ id: "supplier_1", status: "APPROVED" }) },
    commercePrincipal: { findUnique: vi.fn().mockResolvedValue({ id: "principal_1", kind: "SUPPLIER", status: "ACTIVE" }) },
    supplierMembership: {
      findUnique: vi.fn().mockResolvedValue(null), findFirst: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: "membership_1" }),
      update: vi.fn().mockResolvedValue({ id: "membership_1" }),
    },
    auditEvent: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)), supplierMembership: tx.supplierMembership };
  return { db, tx };
}
const grant = {
  supplierId: "supplier_1", principalId: "principal_1", role: "SUPPLIER_ADMIN" as const,
  capabilities: ["OFFER_READ", "OFFER_WRITE"] as const, approvalRef: "owner-ticket-42",
  actorStaffUserId: "staff_1", staffSessionId: "session_1", mfaVerifiedAt: mfa, now,
};
describe("supplier membership governance", () => {
  it("grants explicit capabilities only to approved supplier and active supplier principal", async () => {
    const { db, tx } = setup();
    const result = await approveSupplierMembership(db as never, grant);
    expect(result.membershipId).toBe("membership_1");
    expect(tx.supplierMembership.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "ACTIVE", capabilities: ["OFFER_READ", "OFFER_WRITE"] }),
    }));
    expect(tx.auditEvent.create).toHaveBeenCalledOnce();
  });
  it("denies Procurement from granting supplier identity access", async () => {
    const { db, tx } = setup("PROCUREMENT");
    await expect(approveSupplierMembership(db as never, grant)).rejects.toThrow();
    expect(tx.supplierMembership.create).not.toHaveBeenCalled();
  });
  it("does not infer permissions from supplier role labels", () => {
    expect(hasSupplierCapability({ capabilities: ["OFFER_READ"] }, "OFFER_WRITE")).toBe(false);
    expect(hasSupplierCapability(null, "OFFER_READ")).toBe(false);
  });
  it("revokes active supplier membership with an audit event", async () => {
    const { db, tx } = setup();
    tx.supplierMembership.findUnique.mockResolvedValue({
      id: "membership_1", status: "ACTIVE", supplierId: "supplier_1", principalId: "principal_1",
    });
    await revokeSupplierMembership(db as never, {
      membershipId: "membership_1", actorStaffUserId: "staff_1",
      staffSessionId: "session_1", mfaVerifiedAt: mfa, now,
    });
    expect(tx.supplierMembership.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "SUSPENDED", revokedAt: now, version: { increment: 1 } },
    }));
  });
  it("loads only active memberships for an approved supplier and active supplier principal", async () => {
    const { db } = setup();
    db.supplierMembership.findFirst.mockResolvedValue({
      id: "membership_1", supplierId: "supplier_1", principalId: "principal_1",
      role: "SUPPLIER_ADMIN", capabilities: ["OFFER_READ"],
    });
    const context = await loadSupplierMembershipContext(db as never, "principal_1", "supplier_1", now);
    expect(context?.capabilities).toEqual(["OFFER_READ"]);
    expect(db.supplierMembership.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ principalId: "principal_1", supplierId: "supplier_1", status: "ACTIVE" }),
    }));
  });
});
