import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { submitSupplierStockReceipt, updateOwnSupplierOffer } from "./supplier-commerce";
import { lockSupplierAuthorization, assertSupplierAuthorizationFresh } from "./supplier-authorization-transaction";
import { requireVerifiedPayment } from "./payment-evidence";
vi.mock("./supplier-authorization-transaction", () => ({ lockSupplierAuthorization: vi.fn(), assertSupplierAuthorizationFresh: vi.fn() }));
vi.mock("./supplier-capacity", () => ({ lockOffers: vi.fn(), assertOfferCapacityLedger: vi.fn() }));
// Isolate receipt mechanics; this is not a payment-verification test.
vi.mock("./payment-evidence", () => ({ requireVerifiedPayment: vi.fn().mockResolvedValue(undefined) }));

const now = new Date("2026-11-30T12:00:00.000Z");
function setup(capabilities: string[] = ["OFFER_WRITE", "INVENTORY_WRITE"]) {
  vi.mocked(lockSupplierAuthorization).mockImplementation(async (_tx, _authorization, _supplier, capability) => {
    if (!capabilities.includes(capability)) throw new Error("denied");
    return { principal: { id: "pr1" }, checkedAt: now } as never;
  });
  vi.mocked(assertSupplierAuthorizationFresh).mockResolvedValue(now);
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{id:"pol1"}]),
    supplierCapacityReservation: { findUnique: vi.fn().mockResolvedValue({status:"COMMITTED"}) },
    supplierMembership: { findFirst: vi.fn().mockResolvedValue({ id: "m1", capabilities }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({ id: "s1", foodSafetyVerified: true, foodSafetyValidUntil: new Date(now.getTime()+86400000) }) },
    product: { findUnique: vi.fn().mockResolvedValue({ id: "p1", status: "ACTIVE", requiresColdChain: false }) },
    supplierProduct: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "offer1" }), update: vi.fn() },
    inventoryLocation: { findUnique: vi.fn().mockResolvedValue({ id: "loc1", isActive: true, locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: "s1" }) },
    supplierStockReceipt: {
      create: vi.fn().mockResolvedValue({ id: "receipt1", status: "PENDING_REVIEW" }),
      aggregate: vi.fn().mockImplementation(async (args: { where: { status: string } }) =>
        ({ _sum: { quantityMilli: args.where.status === "ACCEPTED" ? 2000n : 0n } })),
    },
    purchaseOrderLine: { findUnique: vi.fn().mockResolvedValue({ id: "pol1", productId: "p1", supplierProductId: "offer1",
      quantity: new Prisma.Decimal("10"), receivedQuantity: new Prisma.Decimal("2"),
      purchaseOrder: { id: "po1", supplierId: "s1", customerOrderId: "order1", status: "ACKNOWLEDGED" } }) },
    supplierAuditEvent: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}
const authorization = { sessionToken: "a".repeat(43), sessionId: "session", principalId: "pr1", principalVersion: 0, membershipId: "member", membershipVersion: 0 };
const offer = { supplierId: "s1", authorization, productId: "p1", unitCostMinor: 10000,
  minimumOrderQtyMilli: 1000, leadTimeHours: 24, available: true, availableQuantityMilli: 5000,
  coldChainCapable: false, priceValidUntil: new Date(now.getTime()+3600000) };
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
      supplierId: "s1", authorization, productId: "p1", locationId: "loc1",
      lotCode: "LOT-1", quantityMilli: 25000,
    });
    expect(result).toEqual({ receiptId: "receipt1", status: "PENDING_REVIEW" });
    expect(tx.supplierStockReceipt.create).toHaveBeenCalledOnce();
    expect(tx.supplierAuditEvent.create).toHaveBeenCalledOnce();
    expect(tx.supplierProduct.create).not.toHaveBeenCalled();
  });
  it("links partial receipt declarations to acknowledged supplier PO lines and checks outstanding quantity", async () => {
    const { db, tx } = setup();
    await submitSupplierStockReceipt(db as never, {
      supplierId: "s1", authorization, productId: "p1", locationId: "loc1",
      lotCode: "LOT-PO-1", quantityMilli: 3000, purchaseOrderLineId: "pol1",
    });
    expect(tx.supplierStockReceipt.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ purchaseOrderLineId: "pol1", quantityMilli: 3000n }),
    }));
  });
  it("awaits an asynchronous payment refusal before writing a linked receipt", async () => {
    const { db, tx } = setup();
    vi.mocked(requireVerifiedPayment).mockImplementationOnce(async () => {
      await Promise.resolve();
      throw new Error("asynchronous payment refusal");
    });
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", authorization, productId: "p1", locationId: "loc1",
      lotCode: "LOT-PO-ASYNC", quantityMilli: 1000, purchaseOrderLineId: "pol1",
    })).rejects.toThrow("asynchronous payment refusal");
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
    expect(tx.supplierAuditEvent.create).not.toHaveBeenCalled();
  });
  it("rejects a PO receipt that exceeds remaining ordered quantity", async () => {
    const { db, tx } = setup();
    tx.purchaseOrderLine.findUnique.mockResolvedValue({
      id: "pol1", productId: "p1", supplierProductId: "offer1", quantity: new Prisma.Decimal("10"),
      receivedQuantity: new Prisma.Decimal("8"), purchaseOrder: { id: "po1", supplierId: "s1", customerOrderId: "order1", status: "ACKNOWLEDGED" },
    });
    tx.supplierStockReceipt.aggregate.mockImplementation(async (args: { where: { status: string } }) =>
      ({ _sum: { quantityMilli: args.where.status === "ACCEPTED" ? 8000n : 0n } }));
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", authorization, productId: "p1", locationId: "loc1",
      lotCode: "LOT-PO-2", quantityMilli: 3000, purchaseOrderLineId: "pol1",
    })).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
  });
  it("rejects receipt at another supplier's non-hub location", async () => {
    const { db, tx } = setup();
    tx.inventoryLocation.findUnique.mockResolvedValue({
      id: "loc1", isActive: true, locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: "other",
    });
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", authorization, productId: "p1", locationId: "loc1",
      lotCode: "LOT-1", quantityMilli: 25000,
    })).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
  });
  it("does not treat another supplier's partner hub as a custody entitlement", async () => {
    const { db, tx } = setup();
    tx.inventoryLocation.findUnique.mockResolvedValue({
      id: "loc1", isActive: true, locationType: "PARTNER_HUB", custodianSupplierId: "other",
    });
    const receipt = { supplierId: "s1", authorization, productId: "p1", locationId: "loc1", lotCode: "LOT-1", quantityMilli: 1000 };
    await expect(submitSupplierStockReceipt(db as never, receipt)).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
    tx.inventoryLocation.findUnique.mockResolvedValue({
      id: "loc1", isActive: true, locationType: "PARTNER_HUB", custodianSupplierId: null,
    });
    await expect(submitSupplierStockReceipt(db as never, receipt)).resolves.toMatchObject({ status: "PENDING_REVIEW" });
  });
  it("denies receipt submission without INVENTORY_WRITE", async () => {
    const { db, tx } = setup(["OFFER_WRITE"]);
    await expect(submitSupplierStockReceipt(db as never, {
      supplierId: "s1", authorization, productId: "p1", locationId: "loc1",
      lotCode: "LOT-1", quantityMilli: 25000,
    })).rejects.toThrow();
    expect(tx.supplierStockReceipt.create).not.toHaveBeenCalled();
  });
});
