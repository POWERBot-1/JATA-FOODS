import { describe, expect, it, vi } from "vitest";
import { submitSupplierStockReceipt, updateOwnSupplierOffer } from "./supplier-commerce";

const now = new Date("2026-11-30T12:00:00.000Z");
function setup(capabilities: string[] = ["OFFER_WRITE", "INVENTORY_WRITE"]) {
  const tx = {
    supplierMembership: { findFirst: vi.fn().mockResolvedValue({ id: "m1", capabilities }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({ id: "s1", foodSafetyVerified: true, foodSafetyValidUntil: new Date(now.getTime()+86400000) }) },
    product: { findUnique: vi.fn().mockResolvedValue({ id: "p1", status: "ACTIVE", requiresColdChain: false }) },
    supplierProduct: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "offer1" }), update: vi.fn() },
    inventoryLocation: { findUnique: vi.fn().mockResolvedValue({ id: "loc1", isActive: true, locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: "s1" }) },
    supplierStockReceipt: {
      create: vi.fn().mockResolvedValue({ id: "receipt1", status: "PENDING_REVIEW" }),
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantityMilli: 0n } }),
    },
    purchaseOrderLine: { findUnique: vi.fn().mockResolvedValue({ id: "pol1", productId: "p1",
      quantity: { toString: () => "10" }, receivedQuantity: { toString: () => "2" },
      purchaseOrder: { supplierId: "s1", status: "ACKNOWLEDGED" } }) },
    supplierAuditEvent: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}
const offer = { supplierId: "s1", principalId: "pr1", productId: "p1", unitCostMinor: 10000,
  minimumOrderQtyMilli: 1000, leadTimeHours: 24, available: true, availableQuantityMilli: 5000,
  coldChainCapable: false, priceValidUntil: new Date(now.getTime()+3600000), now };
describe("supplier self-service commerce boundary", () => {
  it("allows a supplier member with explicit OFFER_WRITE to update its own offer", async () => {
    const { db, tx } = setup();
    const result = await updateOwnSupplierOffer(db as never, offer);
    expect(result).toEqual({ offerId: "offer1", created: true });
    expect(tx.supplierProduct.create).toHaveBeenCalledOnce();
    expect(tx.supplierAuditEvent.create).toHaveBeenCalledOnce();
  });
  it("denies offer writes without OFFER_WRITE", async () => {
    const { db, tx } = setup(["OFFER_READ"]);
    await expect(updateOwnSupplierOffer(db as never, offer)).rejects.toThrow();
    expect(tx.supplierProduct.create).not.toHaveBeenCalled();
  });
  it("accepts stock receipt declaration into review queue without creating sellable stock", async () => {
    const { db, tx } = setup();
    const result = await submitSupplierStockReceipt(db as never, {
      supplierId: "s1", principalId: "pr1", productId: "p1", locationId: "loc1",
      lotCode: "LOT-1", quantityMilli: 25000, now,
    });
    expect(result).toEqual({ receiptId: "receipt1", status: "PENDING_REVIEW" });
    expect(tx.supplierStockReceipt.create).toHaveBeenCalledOnce();
    expect(tx.supplierAuditEvent.create).toHaveBeenCalledOnce();
    expect(tx.supplierProduct.create).not.toHaveBeenCalled();
  });
  it("links partial receipt declarations to acknowledged supplier PO lines and checks outstanding quantity", async () => {
    const { db, tx } = setup();
    await submitSupplierStockReceipt(db as never, {
      supplierId: "s1", principalId: "pr1", productId: "p1", locationId: "loc1",
      lotCode: "LOT-PO-1", quantityMilli: 3000, purchaseOrderLineId: "pol1", now,
    });
    expect(tx.supplierStockReceipt.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ purchaseOrderLineId: "pol1", quantityMilli: 3000n }),
    }));
  });
  it("rejects a PO receipt that exceeds remaining ordered quantity", async () => {
    const { db, tx } = setup();
    tx.purchaseOrderLine.findUnique.mockResolvedValue({
      id: "pol1", productId: "p1", quantity: { toString: () => "10" },
      receivedQuantity: { toString: () => "8" }, purchaseOrder: { supplierId: "s1", status: "ACKNOWLEDGED" },
    });
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", principalId: "pr1", productId: "p1", locationId: "loc1",
      lotCode: "LOT-PO-2", quantityMilli: 3000, purchaseOrderLineId: "pol1", now,
    })).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
  });
  it("rejects receipt at another supplier's non-hub location", async () => {
    const { db, tx } = setup();
    tx.inventoryLocation.findUnique.mockResolvedValue({
      id: "loc1", isActive: true, locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: "other",
    });
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", principalId: "pr1", productId: "p1", locationId: "loc1",
      lotCode: "LOT-1", quantityMilli: 25000, now,
    })).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
  });
  it("denies receipt submission without INVENTORY_WRITE", async () => {
    const { db, tx } = setup(["OFFER_WRITE"]);
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", principalId: "pr1", productId: "p1", locationId: "loc1",
      lotCode: "LOT-1", quantityMilli: 25000, now,
    })).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
  });
});
