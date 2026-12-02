import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  lock: vi.fn(), fresh: vi.fn(), transaction: vi.fn(), raw: vi.fn(),
  selection: vi.fn(), decisionFind: vi.fn(), decisionCreate: vi.fn(), update: vi.fn(), audit: vi.fn(),
  lockOffers: vi.fn(), capacity: vi.fn(),
}));
vi.mock("./staff-authorization-transaction", () => ({
  lockStaffAuthorization: mocks.lock, assertStaffAuthorizationFresh: mocks.fresh,
}));
vi.mock("./supplier-capacity", () => ({
  lockOffers: mocks.lockOffers, assertOfferCapacityLedger: mocks.capacity,
}));
import { decideBuyerQuoteOffer, ProcurementReviewRejectedError } from "./procurement-review-decisions";

const now = new Date("2026-12-02T08:00:00.000Z");
const dec = (value: string) => new Prisma.Decimal(value);
function candidate() {
  return {
    id: "selection-1", selectionNumber: "SEL-1", requestId: "request-1", offerId: "offer-1",
    principalId: "buyer-principal-1", membershipId: "membership-1", tenantId: "tenant-1", buyerId: "buyer-1",
    status: "PENDING_REVIEW", currency: "KES", subtotal: dec("100.00"), selectedAt: new Date("2026-12-02T07:00:00.000Z"),
    request: { id: "request-1", status: "SUBMITTED", currency: "KES", tenantId: "tenant-1", buyerId: "buyer-1",
      principalId: "buyer-principal-1", membershipId: "membership-1", cartId: "cart-1",
      membership: { id: "membership-1", tenantId: "tenant-1", buyerId: "buyer-1", principalId: "buyer-principal-1",
        status: "ACTIVE", suspendedAt: null, revokedAt: null, expiresAt: null, approvedAt: new Date("2026-12-01T00:00:00.000Z") },
      buyer: { status: "ACTIVE" }, tenant: { status: "ACTIVE" },
      principal: { kind: "CUSTOMER", status: "ACTIVE", suspendedAt: null, revokedAt: null },
      cart: { id: "cart-1", tenantId: "tenant-1", buyerId: "buyer-1", principalId: "buyer-principal-1", membershipId: "membership-1" }, lines: [
      { productId: "product-1", productName: "Tomatoes", productSku: "TOM-1", quantity: dec("10"), currency: "KES" },
    ] },
    offer: { id: "offer-1", requestId: "request-1", status: "SUBMITTED", currency: "KES",
      subtotal: dec("100.00"), validUntil: new Date("2026-12-03T08:00:00.000Z"), supplierId: "supplier-1",
      supplier: { status: "APPROVED", foodSafetyVerified: true, foodSafetyEvidenceRef: "evidence-1",
        foodSafetyVerifiedAt: new Date("2026-12-01T08:00:00.000Z"), foodSafetyValidUntil: new Date("2027-01-01T00:00:00.000Z") },
      lines: [{ productId: "product-1", productName: "Tomatoes", productSku: "TOM-1",
        quantity: dec("10"), unitPrice: dec("10"), lineTotal: dec("100"), minimumOrderQty: dec("1"),
        availableQuantity: dec("20"), currency: "KES", leadTimeHours: 24,
        supplierProduct: { id: "supplier-product-1", supplierId: "supplier-1", productId: "product-1", available: true, availableQuantity: dec("20"), minimumOrderQty: dec("1"),
          currency: "KES", coldChainCapable: true, lastAvailabilityConfirmedAt: new Date("2026-12-02T07:00:00.000Z"),
          priceValidUntil: new Date("2026-12-04T08:00:00.000Z") },
        product: { requiresColdChain: false, status: "ACTIVE" },
      }],
    },
  };
}
const authorization = { sessionToken: "x".repeat(43), sessionId: "session-1", staffUserId: "staff-1", staffVersion: 2 };
let tx: Record<string, unknown>;

describe("procurement review decisions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lock.mockResolvedValue({ staffUserId: "staff-1", sessionId: "session-1", mfaVerifiedAt: new Date("2026-12-02T07:59:00.000Z") });
    mocks.fresh.mockResolvedValue(now);
    mocks.raw.mockResolvedValue([{ id: "selection-1" }]);
    mocks.selection.mockResolvedValue(candidate());
    mocks.decisionFind.mockResolvedValue(null);
    mocks.decisionCreate.mockImplementation(async ({ data }) => ({ id: "decision-1", ...data }));
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.audit.mockResolvedValue({});
    mocks.lockOffers.mockResolvedValue(undefined);
    mocks.capacity.mockResolvedValue({ remaining: dec("20"), issues: [] });
    tx = {
      $queryRaw: mocks.raw,
      buyerQuoteOfferSelection: { findUnique: mocks.selection, updateMany: mocks.update },
      procurementReviewDecision: { findUnique: mocks.decisionFind, create: mocks.decisionCreate },
      auditEvent: { create: mocks.audit },
    };
    mocks.transaction.mockImplementation(async (callback: (value: unknown) => unknown) => callback(tx));
  });

  it("authorizes, revalidates, hashes, transitions and audits in one transaction", async () => {
    const db = { $transaction: mocks.transaction } as never;
    const result = await decideBuyerQuoteOffer(db, {
      authorization, selectionId: "selection-1", decision: "APPROVED",
      reasonCode: "PRICE_AND_TERMS_ACCEPTABLE",
    });
    expect(result).toMatchObject({ decision: "APPROVED", selectionId: "selection-1", idempotent: false });
    expect(result.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(mocks.lock).toHaveBeenCalledWith(tx, authorization, "PROCUREMENT_REVIEW");
    expect(mocks.decisionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      selectionId: "selection-1", requestId: "request-1", offerId: "offer-1",
    }) }));
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: "selection-1", status: "PENDING_REVIEW" }, data: { status: "APPROVED" } });
    expect(mocks.audit).toHaveBeenCalledOnce();
    expect(mocks.audit.mock.calls[0][0].data.metadata.effects).toContain("NO_PURCHASE_ORDER");
  });

  it("returns an identical existing decision idempotently and rejects an opposite decision", async () => {
    mocks.decisionFind.mockResolvedValue({ id: "decision-existing", decisionNumber: "PRD-OLD",
      decision: "APPROVED", reasonCode: "OTHER", explanation: null, decidedAt: now, snapshotHash: "a".repeat(64) });
    const db = { $transaction: mocks.transaction } as never;
    const result = await decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "APPROVED", reasonCode: "OTHER" });
    expect(result).toMatchObject({ decisionId: "decision-existing", idempotent: true });
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "REJECTED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("blocks approval when buyer authority is revoked or current supplier capacity is insufficient", async () => {
    const suspended = candidate();
    suspended.request.membership.status = "SUSPENDED";
    mocks.selection.mockResolvedValue(suspended);
    const db = { $transaction: mocks.transaction } as never;
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "APPROVED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();

    mocks.selection.mockResolvedValue(candidate());
    mocks.capacity.mockResolvedValue({ remaining: dec("9.999"), issues: [] });
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "APPROVED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.lockOffers).toHaveBeenCalledWith(tx, ["supplier-product-1"]);
    expect(mocks.capacity).toHaveBeenCalledWith(tx, "supplier-product-1");
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("blocks approval of expired offers but permits a reasoned rejection", async () => {
    const expired = candidate();
    expired.offer.validUntil = new Date("2026-12-01T00:00:00.000Z");
    mocks.selection.mockResolvedValue(expired);
    const db = { $transaction: mocks.transaction } as never;
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "APPROVED", reasonCode: "OTHER" })).rejects.toBeInstanceOf(ProcurementReviewRejectedError);
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();

    const rejected = await decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "REJECTED", reasonCode: "SUPPLIER_COMPLIANCE_FAILURE", explanation: "Offer expired" });
    expect(rejected).toMatchObject({ decision: "REJECTED", selectionId: "selection-1", idempotent: false });
    expect(mocks.decisionCreate).toHaveBeenCalledOnce();
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("fails closed when duplicate buyer request lines would be collapsed during coverage checks", async () => {
    const duplicated = candidate();
    duplicated.request.lines.push({ ...duplicated.request.lines[0] });
    mocks.selection.mockResolvedValue(duplicated);
    const db = { $transaction: mocks.transaction } as never;

    await expect(decideBuyerQuoteOffer(db, {
      authorization, selectionId: "selection-1", decision: "APPROVED", reasonCode: "OTHER",
    })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("rejects approval when supplier-product ownership or product linkage does not match the offer", async () => {
    const mismatched = candidate();
    mismatched.offer.lines[0].supplierProduct.supplierId = "supplier-else";
    mocks.selection.mockResolvedValue(mismatched);
    const db = { $transaction: mocks.transaction } as never;
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "APPROVED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();

    mismatched.offer.lines[0].supplierProduct.supplierId = "supplier-1";
    mismatched.offer.lines[0].supplierProduct.productId = "different-product";
    mocks.selection.mockResolvedValue(mismatched);
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "APPROVED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
  });

  it("rejects selections whose tenant, buyer, principal or membership does not match the request", async () => {
    const mismatched = candidate();
    mismatched.request.tenantId = "tenant-other";
    mocks.selection.mockResolvedValue(mismatched);
    const db = { $transaction: mocks.transaction } as never;
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "REJECTED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("rejects requests whose linked buyer membership or cart belongs to another identity", async () => {
    const mismatched = candidate();
    mismatched.request.membership.buyerId = "buyer-other";
    mocks.selection.mockResolvedValue(mismatched);
    const db = { $transaction: mocks.transaction } as never;
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "REJECTED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();

    mismatched.request.membership.buyerId = "buyer-1";
    mismatched.request.cart.membershipId = "membership-other";
    mocks.selection.mockResolvedValue(mismatched);
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "REJECTED", reasonCode: "OTHER" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(mocks.decisionCreate).not.toHaveBeenCalled();
  });

  it("rolls back through the transaction when the audit write fails", async () => {
    mocks.audit.mockRejectedValue(new Error("audit unavailable"));
    const db = { $transaction: mocks.transaction } as never;
    await expect(decideBuyerQuoteOffer(db, { authorization, selectionId: "selection-1",
      decision: "REJECTED", reasonCode: "OTHER" })).rejects.toThrow("audit unavailable");
  });
});
