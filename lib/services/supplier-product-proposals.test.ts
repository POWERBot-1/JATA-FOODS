import { describe, expect, it, vi } from "vitest";

const authorizationMocks = vi.hoisted(() => ({ lock: vi.fn(), assertFresh: vi.fn() }));
vi.mock("./staff-authorization-transaction", () => ({
  lockStaffAuthorization: authorizationMocks.lock,
  assertStaffAuthorizationFresh: authorizationMocks.assertFresh,
}));

import { submitSupplierProductProposal, reviewSupplierProductProposal } from "./supplier-product-proposals";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";

const session = {
  id: "session_1", principalId: "principal_1", supplierId: "supplier_1",
  membership: { membershipId: "membership_1", role: "CATALOGUE_MANAGER", capabilities: ["OFFER_READ", "OFFER_WRITE"] },
} as unknown as ResolvedSupplierSession;
const now = new Date("2026-12-01T12:00:00.000Z");
const authorization = { sessionToken: "A".repeat(43), sessionId: "staff_session_1", staffUserId: "staff_1", staffVersion: 0 };
const lockedOwner = {
  sessionId: "staff_session_1", sessionExpiresAt: new Date("2027-01-01T00:00:00.000Z"),
  staffUserId: "staff_1", staffVersion: 0, role: "OWNER", mfaVerifiedAt: now, checkedAt: now,
};

function submitSetup() {
  const tx = {
    $queryRaw: vi.fn()
      .mockResolvedValueOnce([{ id: "session_1" }])
      .mockResolvedValueOnce([{ id: "principal_1" }])
      .mockResolvedValueOnce([{ id: "supplier_1" }])
      .mockResolvedValueOnce([{ id: "membership_1" }])
      .mockResolvedValueOnce([{ now }]),
    commerceSession: { findUnique: vi.fn().mockResolvedValue({
      id: "session_1", principalId: "principal_1", expiresAt: new Date("2027-01-01"),
      revokedAt: null, rotatedAt: null, authenticatedAt: new Date("2026-11-30"),
    }) },
    commercePrincipal: { findUnique: vi.fn().mockResolvedValue({
      id: "principal_1", kind: "SUPPLIER", status: "ACTIVE", revokedAt: null, suspendedAt: null,
    }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({
      id: "supplier_1", status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: new Date("2027-01-01"),
    }) },
    supplierMembership: { findUnique: vi.fn().mockResolvedValue({
      id: "membership_1", supplierId: "supplier_1", principalId: "principal_1",
      status: "ACTIVE", expiresAt: null, revokedAt: null, capabilities: ["OFFER_WRITE"],
    }) },
    productCategory: { findUnique: vi.fn().mockResolvedValue({ id: "category_1" }) },
    supplierProductProposal: { create: vi.fn().mockResolvedValue({ id: "proposal_1" }) },
    supplierAuditEvent: { create: vi.fn().mockResolvedValue({ id: "audit_1" }) },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}

describe("supplier product proposal submission", () => {
  it("creates a pending proposal with authenticated supplier and principal scope", async () => {
    const { db, tx } = submitSetup();
    const result = await submitSupplierProductProposal(db as never, {
      session, categoryId: "category_1", name: "Fresh chicken", baseUnit: "kg",
      storageType: "CHILLED", requiresColdChain: true, proposedUnitPriceMinor: 85000,
      minimumOrderQtyMilli: 1000,
    });
    expect(result).toEqual({ proposalId: "proposal_1" });
    expect(tx.supplierProductProposal.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        supplierId: "supplier_1", submittedByPrincipalId: "principal_1",
        categoryId: "category_1", currency: "KES",
      }),
    }));
    expect(tx.supplierAuditEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "SUPPLIER_PRODUCT_PROPOSAL_SUBMITTED",
        entityType: "SupplierProductProposal", entityId: "proposal_1",
      }),
    }));
  });

  it("rejects proposals without OFFER_WRITE before opening a transaction", async () => {
    const { db } = submitSetup();
    const readOnly = { ...session, membership: { ...session.membership, capabilities: ["OFFER_READ"] } };
    await expect(submitSupplierProductProposal(db as never, {
      session: readOnly as never, categoryId: "category_1", name: "Fresh chicken", baseUnit: "kg",
      storageType: "CHILLED", requiresColdChain: true, proposedUnitPriceMinor: 85000,
      minimumOrderQtyMilli: 1000,
    })).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

function reviewSetup() {
  const tx = {
    $queryRaw: vi.fn()
      .mockResolvedValueOnce([{ id: "proposal_1" }])
      .mockResolvedValueOnce([{ now }])
      .mockResolvedValueOnce([{ id: "supplier_1" }]),
    supplierProductProposal: {
      findUnique: vi.fn().mockResolvedValue({
        id: "proposal_1", supplierId: "supplier_1", submittedByPrincipalId: "principal_1",
        categoryId: "category_1", name: "Fresh chicken", description: null, baseUnit: "kg",
        unitWeightKg: null, packDescription: null, storageType: "CHILLED", requiresColdChain: true,
        proposedUnitPrice: { toString: () => "850.00" }, currency: "KES",
        minimumOrderQty: { toString: () => "1.000" }, status: "PENDING_REVIEW", publishedProductId: null,
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    supplier: { findUnique: vi.fn().mockResolvedValue({
      id: "supplier_1", status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: new Date("2027-01-01"),
    }) },
    product: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "product_1" }),
    },
    productPrice: { create: vi.fn().mockResolvedValue({ id: "price_1" }) },
    supplierAuditEvent: { create: vi.fn().mockResolvedValue({ id: "audit_1" }) },
  };
  const db = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db, tx };
}

describe("staff product proposal publication", () => {
  it("publishes an active product and KES catalogue price only after transactional OWNER authorization", async () => {
    const { db, tx } = reviewSetup();
    authorizationMocks.lock.mockResolvedValueOnce(lockedOwner);
    authorizationMocks.assertFresh.mockResolvedValueOnce(now);
    const result = await reviewSupplierProductProposal(db as never, {
      proposalId: "proposal_1", authorization, decision: "APPROVE", sku: "JATA-CHICKEN-001",
    });
    expect(authorizationMocks.lock).toHaveBeenCalledWith(tx, authorization, "OWNER_ONLY");
    expect(authorizationMocks.assertFresh).toHaveBeenCalledWith(tx, lockedOwner);
    expect(result).toEqual({ status: "APPROVED", productId: "product_1" });
    expect(tx.product.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ sku: "JATA-CHICKEN-001", status: "ACTIVE" }),
    }));
    expect(tx.productPrice.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ productId: "product_1", currency: "KES", isActive: true }),
    }));
    expect(tx.supplierProductProposal.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "APPROVED", publishedProductId: "product_1" }),
    }));
  });

  it("rejects a proposal when supplier approval or food-safety evidence has lapsed", async () => {
    const { db, tx } = reviewSetup();
    authorizationMocks.lock.mockResolvedValueOnce(lockedOwner);
    authorizationMocks.assertFresh.mockResolvedValueOnce(now);
    tx.supplier.findUnique.mockResolvedValue({
      id: "supplier_1", status: "SUSPENDED", foodSafetyVerified: false, foodSafetyValidUntil: null,
    });
    await expect(reviewSupplierProductProposal(db as never, {
      proposalId: "proposal_1", authorization, decision: "APPROVE", sku: "JATA-CHICKEN-001",
    })).rejects.toThrow();
    expect(tx.product.create).not.toHaveBeenCalled();
    expect(tx.productPrice.create).not.toHaveBeenCalled();
    expect(tx.supplierProductProposal.update).not.toHaveBeenCalled();
  });

  it("rejects a non-OWNER actor before reading or changing proposal state", async () => {
    const { db, tx } = reviewSetup();
    authorizationMocks.lock.mockResolvedValueOnce({ ...lockedOwner, role: "PROCUREMENT" });
    await expect(reviewSupplierProductProposal(db as never, {
      proposalId: "proposal_1", authorization, decision: "REJECT", reviewNotes: "not authorized",
    })).rejects.toThrow(/OWNER/);
    expect(authorizationMocks.lock).toHaveBeenCalledWith(tx, authorization, "OWNER_ONLY");
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.supplierProductProposal.update).not.toHaveBeenCalled();
    expect(tx.product.create).not.toHaveBeenCalled();
    expect(tx.productPrice.create).not.toHaveBeenCalled();
    expect(tx.supplierAuditEvent.create).not.toHaveBeenCalled();
  });

  it("fails closed when authoritative session, role or recent-MFA validation rejects", async () => {
    const { db, tx } = reviewSetup();
    authorizationMocks.lock.mockRejectedValueOnce(new Error("authoritative authorization rejected"));
    await expect(reviewSupplierProductProposal(db as never, {
      proposalId: "proposal_1", authorization, decision: "REJECT",
    })).rejects.toThrow("authoritative authorization rejected");
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.supplierProductProposal.update).not.toHaveBeenCalled();
    expect(tx.product.create).not.toHaveBeenCalled();
    expect(tx.productPrice.create).not.toHaveBeenCalled();
    expect(tx.supplierAuditEvent.create).not.toHaveBeenCalled();
  });
});
