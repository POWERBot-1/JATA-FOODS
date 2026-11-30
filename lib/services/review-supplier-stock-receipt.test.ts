import { describe, expect, it, vi } from "vitest";
import { reviewSupplierStockReceipt } from "./review-supplier-stock-receipt";

const now = new Date("2026-11-30T12:00:00.000Z");
const mfa = new Date(now.getTime()-60_000);
function setup(role: "OWNER" | "PROCUREMENT" | "SUPPORT" = "PROCUREMENT") {
  const tx = {
    staffSession: { findUnique: vi.fn().mockResolvedValue({ staffUserId: "staff1", mfaVerifiedAt: mfa, expiresAt: new Date(now.getTime()+60000), revokedAt: null }) },
    staffUser: { findUnique: vi.fn().mockResolvedValue({ id: "staff1", status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: new Date(now.getTime()-86400000), enabledAt: new Date(now.getTime()-86400000) } }) },
    supplierStockReceipt: {
      findUnique: vi.fn().mockResolvedValue({
        id: "receipt1", supplierId: "supplier1", productId: "product1", locationId: "location1",
        lotCode: "LOT-1", quantityMilli: BigInt(12500), expiryAt: new Date(now.getTime()+86400000),
        temperatureMilliC: 4000, status: "PENDING_REVIEW", evidenceRef: "evidence://receipt",
        purchaseOrderLineId: null, purchaseOrderLine: null,
        supplier: { id: "supplier1", status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: new Date(now.getTime()+86400000) },
        product: { id: "product1", status: "ACTIVE", requiresColdChain: true },
        location: { id: "location1", isActive: true, locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: "supplier1" },
      }),
      update: vi.fn(),
    },
    purchaseOrderLine: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    purchaseOrder: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    stockLot: { create: vi.fn().mockResolvedValue({ id: "lot1" }) },
    stockMovement: { create: vi.fn() },
    auditEvent: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}
const base = { receiptId: "receipt1", reviewReference: "QA-REF-1", actorStaffUserId: "staff1",
  staffSessionId: "session1", mfaVerifiedAt: mfa, now };
describe("supplier receipt independent review", () => {
  it("accepts into quarantined supplier-owned stock without releasing quantity", async () => {
    const { db, tx } = setup();
    const result = await reviewSupplierStockReceipt(db as never, { ...base, decision: "ACCEPT" });
    expect(result).toEqual({ receiptId: "receipt1", status: "ACCEPTED", stockLotId: "lot1" });
    expect(tx.stockLot.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ stockOwnerType: "SUPPLIER", ownerSupplierId: "supplier1",
        quantityReceived: 12.5, quantityAvailable: 0, status: "QUARANTINE" }),
    }));
    expect(tx.stockMovement.create).toHaveBeenCalledOnce();
    expect(tx.auditEvent.create).toHaveBeenCalledOnce();
  });
  it("reconciles accepted partial receipts to the linked PO line without releasing stock", async () => {
    const { db, tx } = setup();
    const receipt = await tx.supplierStockReceipt.findUnique();
    tx.supplierStockReceipt.findUnique.mockResolvedValue({
      ...(receipt as object), purchaseOrderLineId: "pol1",
      purchaseOrderLine: { id: "pol1", quantity: { sub: () => ({}) },
        receivedQuantity: { greaterThanOrEqualTo: () => false },
        purchaseOrder: { id: "po1", supplierId: "supplier1", status: "ACKNOWLEDGED" } },
    });
    tx.purchaseOrderLine.findMany.mockResolvedValue([{ quantity: { greaterThanOrEqualTo: () => false },
      receivedQuantity: { greaterThanOrEqualTo: () => false } }]);
    const result = await reviewSupplierStockReceipt(db as never, { ...base, decision: "ACCEPT" });
    expect(result.status).toBe("ACCEPTED");
    expect(tx.purchaseOrderLine.updateMany).toHaveBeenCalledOnce();
    expect(tx.purchaseOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "po1", status: { in: ["ACKNOWLEDGED", "PARTIALLY_RECEIVED"] } },
      data: { status: "PARTIALLY_RECEIVED" },
    }));
  });
  it("allows rejection without creating stock", async () => {
    const { db, tx } = setup();
    const result = await reviewSupplierStockReceipt(db as never, {
      ...base, decision: "REJECT", rejectionReason: "Damaged packaging",
    });
    expect(result).toEqual({ receiptId: "receipt1", status: "REJECTED", stockLotId: null });
    expect(tx.stockLot.create).not.toHaveBeenCalled();
    expect(tx.supplierStockReceipt.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "REJECTED" }),
    }));
  });
  it("denies non-procurement staff", async () => {
    const { db, tx } = setup("SUPPORT");
    await expect(reviewSupplierStockReceipt(db as never, { ...base, decision: "ACCEPT" })).rejects.toThrow();
    expect(tx.stockLot.create).not.toHaveBeenCalled();
  });
  it("does not accept cold-chain stock without temperature evidence", async () => {
    const { db, tx } = setup();
    const receipt = await tx.supplierStockReceipt.findUnique();
    tx.supplierStockReceipt.findUnique.mockResolvedValue({
      ...(receipt as object), temperatureMilliC: null,
    });
    await expect(reviewSupplierStockReceipt(db as never, { ...base, decision: "ACCEPT" })).rejects.toThrow();
    expect(tx.stockLot.create).not.toHaveBeenCalled();
  });
});
