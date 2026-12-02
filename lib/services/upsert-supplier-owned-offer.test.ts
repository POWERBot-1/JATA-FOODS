import { describe, expect, it, vi } from "vitest";
import { upsertSupplierOwnedOffer } from "./upsert-supplier-owned-offer";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";

const now = new Date("2026-12-01T12:00:00.000Z");
const session = {
  id: "session_1", principalId: "principal_1", supplierId: "supplier_1",
  expiresAt: new Date(now.getTime() + 60_000), assurance: "MFA_VERIFIED",
  membership: { membershipId: "membership_1", role: "SUPPLIER_ADMIN", capabilities: ["OFFER_READ", "OFFER_WRITE"] },
} as unknown as ResolvedSupplierSession;

function setup() {
  const tx = {
    $queryRaw: vi.fn()
      .mockResolvedValueOnce([{ id: "session_1" }])
      .mockResolvedValueOnce([{ id: "principal_1" }])
      .mockResolvedValueOnce([{ id: "supplier_1" }])
      .mockResolvedValueOnce([{ id: "membership_1" }])
      .mockResolvedValueOnce([{ now }])
      .mockResolvedValueOnce([{ now }]),
    commerceSession: { findUnique: vi.fn().mockResolvedValue({
      id: "session_1", principalId: "principal_1", expiresAt: new Date(now.getTime() + 60_000),
      revokedAt: null, rotatedAt: null, authenticatedAt: new Date(now.getTime() - 60_000),
    }) },
    commercePrincipal: { findUnique: vi.fn().mockResolvedValue({
      id: "principal_1", kind: "SUPPLIER", status: "ACTIVE", revokedAt: null, suspendedAt: null,
    }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({
      id: "supplier_1", status: "APPROVED", foodSafetyVerified: true,
      foodSafetyValidUntil: new Date("2027-01-01T00:00:00.000Z"),
    }) },
    supplierMembership: { findUnique: vi.fn().mockResolvedValue({
      id: "membership_1", supplierId: "supplier_1", principalId: "principal_1",
      status: "ACTIVE", expiresAt: null, revokedAt: null, capabilities: ["OFFER_WRITE"],
    }) },
    product: { findUnique: vi.fn().mockResolvedValue({
      id: "product_1", status: "ACTIVE", requiresColdChain: false,
    }) },
    supplierProduct: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "offer_1" }),
      update: vi.fn(),
    },
    supplierAuditEvent: { create: vi.fn().mockResolvedValue({ id: "audit_1" }) },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}

const input = {
  session, productId: "product_1", unitCostMinor: 12500,
  minimumOrderQtyMilli: 1000, leadTimeHours: 24, available: true,
  availableQuantityMilli: 50000, capacityQuantityMilli: 50000,
  coldChainCapable: false, priceValidUntil: new Date("2026-12-15T12:00:00.000Z"),
};

describe("supplier-owned offer writes", () => {
  it("writes only within the verified supplier scope and records supplier audit attribution", async () => {
    const { db, tx } = setup();
    const result = await upsertSupplierOwnedOffer(db as never, input);
    expect(result).toEqual({ offerId: "offer_1", created: true });
    expect(tx.supplierProduct.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ supplierId: "supplier_1", productId: "product_1", currency: "KES" }),
    }));
    expect(tx.supplierAuditEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        supplierId: "supplier_1", principalId: "principal_1",
        action: "SUPPLIER_OFFER_CREATED", entityId: "offer_1",
      }),
    }));
  });

  it("rejects a session without OFFER_WRITE before opening a transaction", async () => {
    const { db } = setup();
    const noWrite = { ...session, membership: { ...session.membership, capabilities: ["OFFER_READ"] } };
    await expect(upsertSupplierOwnedOffer(db as never, { ...input, session: noWrite as never })).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("rechecks membership capability and supplier approval inside the write transaction", async () => {
    const { db, tx } = setup();
    tx.supplierMembership.findUnique.mockResolvedValue({
      id: "membership_1", supplierId: "supplier_1", principalId: "principal_1",
      status: "ACTIVE", expiresAt: null, revokedAt: null, capabilities: ["OFFER_READ"],
    });
    await expect(upsertSupplierOwnedOffer(db as never, input)).rejects.toThrow();
    expect(tx.supplierProduct.create).not.toHaveBeenCalled();
    expect(tx.supplierAuditEvent.create).not.toHaveBeenCalled();
  });

  it("rejects expired food-safety evidence and inactive catalogue products", async () => {
    const first = setup();
    first.tx.supplier.findUnique.mockResolvedValue({
      id: "supplier_1", status: "APPROVED", foodSafetyVerified: true,
      foodSafetyValidUntil: new Date("2026-11-30T00:00:00.000Z"),
    });
    await expect(upsertSupplierOwnedOffer(first.db as never, input)).rejects.toThrow();
    expect(first.tx.supplierProduct.create).not.toHaveBeenCalled();

    const second = setup();
    second.tx.product.findUnique.mockResolvedValue({ id: "product_1", status: "DRAFT", requiresColdChain: false });
    await expect(upsertSupplierOwnedOffer(second.db as never, input)).rejects.toThrow();
    expect(second.tx.supplierProduct.create).not.toHaveBeenCalled();
  });
});
