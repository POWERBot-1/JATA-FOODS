import { describe, expect, it, vi } from "vitest";
import { classifyStockLotOwnership, StockOwnershipRejectedError } from "./classify-stock-ownership";

const now = new Date("2026-11-30T12:00:00.000Z");
const mfa = new Date(now.getTime() - 60_000);
function setup(role: "OWNER" | "PROCUREMENT" = "OWNER") {
  const tx = {
    staffSession: { findUnique: vi.fn().mockResolvedValue({ staffUserId: "staff_1", mfaVerifiedAt: mfa, expiresAt: new Date(now.getTime()+60_000), revokedAt: null }) },
    staffUser: { findUnique: vi.fn().mockResolvedValue({ id: "staff_1", status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: new Date(now.getTime()-86_400_000), enabledAt: new Date(now.getTime()-86_400_000) } }) },
    stockLot: {
      findUnique: vi.fn().mockResolvedValue({
        id: "lot_1", supplierId: "source_supplier", stockOwnerType: "UNCLASSIFIED",
        ownerSupplierId: null, status: "QUARANTINE", quantityAvailable: { greaterThan: () => false },
        location: { id: "loc_1", custodianSupplierId: null },
      }),
      update: vi.fn().mockResolvedValue({ id: "lot_1", stockOwnerType: "JATA", ownerSupplierId: null }),
    },
    supplier: { findUnique: vi.fn().mockResolvedValue({ id: "supplier_1", status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: new Date(now.getTime()+86_400_000) }) },
    inventoryLocation: { findUnique: vi.fn() },
    auditEvent: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}

describe("stock ownership classification", () => {
  it("classifies quarantined stock as JATA-owned only with OWNER authority and JATA custody", async () => {
    const { db, tx } = setup("OWNER");
    const result = await classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "JATA", actorStaffUserId: "staff_1",
      staffSessionId: "session_1", mfaVerifiedAt: mfa, now,
    });
    expect(result).toEqual({ lotId: "lot_1", ownerType: "JATA", ownerSupplierId: null });
    expect(tx.stockLot.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { stockOwnerType: "JATA", ownerSupplierId: null },
    }));
    expect(tx.auditEvent.create).toHaveBeenCalledOnce();
  });

  it("does not allow Procurement to classify JATA-owned inventory", async () => {
    const { db, tx } = setup("PROCUREMENT");
    await expect(classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "JATA", actorStaffUserId: "staff_1",
      staffSessionId: "session_1", mfaVerifiedAt: mfa, now,
    })).rejects.toBeInstanceOf(StockOwnershipRejectedError);
    expect(tx.stockLot.update).not.toHaveBeenCalled();
  });

  it("requires approved supplier ownership and preserves source supplier distinction", async () => {
    const { db, tx } = setup("PROCUREMENT");
    tx.stockLot.update.mockResolvedValue({ id: "lot_1", stockOwnerType: "SUPPLIER", ownerSupplierId: "supplier_1" });
    const result = await classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "SUPPLIER", ownerSupplierId: "supplier_1",
      actorStaffUserId: "staff_1", staffSessionId: "session_1", mfaVerifiedAt: mfa, now,
    });
    expect(result.ownerSupplierId).toBe("supplier_1");
    expect(result.ownerType).toBe("SUPPLIER");
    expect(tx.stockLot.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { stockOwnerType: "SUPPLIER", ownerSupplierId: "supplier_1" },
    }));
  });

  it("rejects expired MFA and leaves inventory untouched", async () => {
    const { db, tx } = setup();
    await expect(classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "JATA", actorStaffUserId: "staff_1",
      staffSessionId: "session_1", mfaVerifiedAt: new Date(now.getTime()-60*60*1000), now,
    })).rejects.toThrow();
    expect(tx.stockLot.update).not.toHaveBeenCalled();
  });
});
