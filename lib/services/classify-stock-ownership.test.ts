import { describe, expect, it, vi } from "vitest";
import { classifyStockLotOwnership, StockOwnershipRejectedError } from "./classify-stock-ownership";
import { lockStaffAuthorization, assertStaffAuthorizationFresh } from "./staff-authorization-transaction";
vi.mock("./staff-authorization-transaction", () => ({ lockStaffAuthorization: vi.fn(), assertStaffAuthorizationFresh: vi.fn() }));

const now = new Date("2026-11-30T12:00:00.000Z");
const mfa = new Date(now.getTime() - 60_000);
const authorization = { sessionToken: "valid", sessionId: "session_1", staffUserId: "staff_1", staffVersion: 0 };
function setup(role: "OWNER" | "PROCUREMENT" = "OWNER") {
  vi.mocked(lockStaffAuthorization).mockImplementation(async (_tx, auth) => { if (auth.sessionToken !== "valid") throw new Error("denied"); return { staffUserId: "staff_1", checkedAt: now, role } as never; });
  vi.mocked(assertStaffAuthorizationFresh).mockResolvedValue(now);
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{id:"lot_1"}]),
    staffSession: { findUnique: vi.fn().mockResolvedValue({ staffUserId: "staff_1", mfaVerifiedAt: mfa, expiresAt: new Date(now.getTime()+60_000), revokedAt: null }) },
    staffUser: { findUnique: vi.fn().mockResolvedValue({ id: "staff_1", status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: new Date(now.getTime()-86_400_000), enabledAt: new Date(now.getTime()-86_400_000) } }) },
    stockLot: {
      findUnique: vi.fn().mockResolvedValue({
        id: "lot_1", supplierId: "source_supplier", stockOwnerType: "UNCLASSIFIED",
        ownerSupplierId: null, status: "QUARANTINE", quantityAvailable: { equals: () => true }, quantityReserved: { equals: () => true },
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
      lotId: "lot_1", ownerType: "JATA", authorization,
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
      lotId: "lot_1", ownerType: "JATA", authorization,
    })).rejects.toBeInstanceOf(StockOwnershipRejectedError);
    expect(tx.stockLot.update).not.toHaveBeenCalled();
  });

  it("requires approved supplier ownership and preserves source supplier distinction", async () => {
    const { db, tx } = setup("PROCUREMENT");
    tx.stockLot.update.mockResolvedValue({ id: "lot_1", stockOwnerType: "SUPPLIER", ownerSupplierId: "supplier_1" });
    const result = await classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "SUPPLIER", ownerSupplierId: "supplier_1",
      authorization,
    });
    expect(result.ownerSupplierId).toBe("supplier_1");
    expect(result.ownerType).toBe("SUPPLIER");
    expect(tx.stockLot.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { stockOwnerType: "SUPPLIER", ownerSupplierId: "supplier_1" },
    }));
  });

  it("blocks classification into a different supplier's custody without an entitlement", async () => {
    const { db, tx } = setup("PROCUREMENT");
    const lot = await tx.stockLot.findUnique();
    tx.stockLot.findUnique.mockResolvedValue({ ...lot, location: { id: "loc_1", custodianSupplierId: "other_supplier" } });
    await expect(classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "SUPPLIER", ownerSupplierId: "supplier_1", authorization,
    })).rejects.toThrow("Cross-supplier custody");
    expect(tx.stockLot.update).not.toHaveBeenCalled();
  });

  it("rejects invalid bearer and leaves inventory untouched", async () => {
    const { db, tx } = setup();
    await expect(classifyStockLotOwnership(db as never, {
      lotId: "lot_1", ownerType: "JATA", authorization: { ...authorization, sessionToken: "invalid" },
    })).rejects.toThrow();
    expect(tx.stockLot.update).not.toHaveBeenCalled();
  });
});
