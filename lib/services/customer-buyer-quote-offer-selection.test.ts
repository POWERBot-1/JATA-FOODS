import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({ lock: vi.fn(), fresh: vi.fn(), stepUp: vi.fn() }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  lockBuyerAuthorization: mocks.lock,
  assertBuyerAuthorizationFresh: mocks.fresh,
  requireBuyerStepUp: mocks.stepUp,
}));
import {
  BuyerQuoteOfferSelectionRejectedError,
  selectBuyerQuoteOffer,
} from "@/lib/services/customer-buyer-quote-offer-selection";

const now = new Date("2026-12-02T12:00:00.000Z");
const authorization = {
  tenant: { id: "tenant-1", buyerId: "buyer-1" },
  principal: { id: "principal-1" },
  membership: { id: "membership-1" },
};
function database() {
  const tx = {
    buyerQuoteRequest: { findFirst: vi.fn().mockResolvedValue({
      id: "request-id", requestNumber: "JQR-1234567890ABCDEF", status: "SUBMITTED", currency: "KES",
    }) },
    $queryRaw: vi.fn().mockResolvedValue([{ id: "locked" }]),
    buyerQuoteOfferSelection: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({
        selectionNumber: "JQS-0123456789ABCDEF", status: "PENDING_REVIEW",
        currency: "KES", subtotal: new Prisma.Decimal("2400.00"),
      }),
    },
    supplierQuoteOffer: { findFirst: vi.fn().mockResolvedValue({
      id: "offer-id", subtotal: new Prisma.Decimal("2400.00"), currency: "KES",
      validUntil: new Date("2026-12-10T00:00:00Z"),
      supplier: { id: "supplier-1", status: "APPROVED", foodSafetyVerified: true,
        foodSafetyValidUntil: new Date("2027-01-01T00:00:00Z") },
      lines: [{ productId: "product-1", quantity: new Prisma.Decimal("20"),
        lineTotal: new Prisma.Decimal("2400.00"), currency: "KES" }],
    }) },
    buyerQuoteRequestLine: { findMany: vi.fn().mockResolvedValue([
      { productId: "product-1", quantity: new Prisma.Decimal("20"), currency: "KES" },
    ]) },
  };
  const db = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(tx)) };
  return { db, tx };
}

describe("buyer quote offer selection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lock.mockResolvedValue(authorization);
    mocks.fresh.mockResolvedValue(now);
    mocks.stepUp.mockResolvedValue(now);
  });

  it("records a complete offer selection for procurement review without creating an order", async () => {
    const { db, tx } = database();
    const result = await selectBuyerQuoteOffer(db as never, "opaque-session-token", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    });
    expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), "opaque-session-token", "tenant-1", undefined, "ORDER_SUBMIT");
    expect(result).toEqual({
      selectionNumber: "JQS-0123456789ABCDEF", status: "PENDING_REVIEW",
      currency: "KES", subtotal: "2400.00", replayed: false,
    });
    expect(tx.buyerQuoteOfferSelection.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        requestId: "request-id", offerId: "offer-id", status: "PENDING_REVIEW",
        principalId: "principal-1", membershipId: "membership-1",
      }),
    }));
    expect(tx).not.toHaveProperty("purchaseOrder");
    expect(mocks.stepUp).toHaveBeenCalledTimes(2);
  });

  it("rejects partial offers that do not cover every requested product", async () => {
    const { db, tx } = database();
    tx.buyerQuoteRequestLine.findMany.mockResolvedValueOnce([
      { productId: "product-1", quantity: new Prisma.Decimal("20"), currency: "KES" },
      { productId: "product-2", quantity: new Prisma.Decimal("5"), currency: "KES" },
    ]);
    await expect(selectBuyerQuoteOffer(db as never, "opaque-session-token", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    })).rejects.toBeInstanceOf(BuyerQuoteOfferSelectionRejectedError);
    expect(tx.buyerQuoteOfferSelection.create).not.toHaveBeenCalled();
  });

  it("rejects quantity mismatches and unreconciled totals", async () => {
    const { db, tx } = database();
    tx.buyerQuoteRequestLine.findMany.mockResolvedValueOnce([
      { productId: "product-1", quantity: new Prisma.Decimal("19"), currency: "KES" },
    ]);
    await expect(selectBuyerQuoteOffer(db as never, "opaque-session-token", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    })).rejects.toBeInstanceOf(BuyerQuoteOfferSelectionRejectedError);
    tx.buyerQuoteRequestLine.findMany.mockResolvedValueOnce([
      { productId: "product-1", quantity: new Prisma.Decimal("20"), currency: "KES" },
    ]);
    tx.supplierQuoteOffer.findFirst.mockResolvedValueOnce({
      id: "offer-id", subtotal: new Prisma.Decimal("2500.00"), currency: "KES",
      validUntil: new Date("2026-12-10T00:00:00Z"),
      supplier: { id: "supplier-1", status: "APPROVED", foodSafetyVerified: true,
        foodSafetyValidUntil: new Date("2027-01-01T00:00:00Z") },
      lines: [{ productId: "product-1", quantity: new Prisma.Decimal("20"),
        lineTotal: new Prisma.Decimal("2400.00"), currency: "KES" }],
    });
    await expect(selectBuyerQuoteOffer(db as never, "opaque-session-token", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    })).rejects.toBeInstanceOf(BuyerQuoteOfferSelectionRejectedError);
    expect(tx.buyerQuoteOfferSelection.create).not.toHaveBeenCalled();
  });

  it("makes retries idempotent for the same selected offer and conflicts on a different offer", async () => {
    const { db, tx } = database();
    tx.buyerQuoteOfferSelection.findUnique.mockResolvedValueOnce({
      selectionNumber: "JQS-0123456789ABCDEF", offerId: "offer-id",
      status: "PENDING_REVIEW", currency: "KES", subtotal: new Prisma.Decimal("2400.00"),
    });
    const replay = await selectBuyerQuoteOffer(db as never, "opaque-session-token", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    });
    expect(replay.replayed).toBe(true);
    tx.buyerQuoteOfferSelection.findUnique.mockResolvedValueOnce({
      selectionNumber: "JQS-0123456789ABCDEF", offerId: "another-offer",
      status: "PENDING_REVIEW", currency: "KES", subtotal: new Prisma.Decimal("2400.00"),
    });
    tx.supplierQuoteOffer.findFirst.mockResolvedValueOnce(null);
    await expect(selectBuyerQuoteOffer(db as never, "opaque-session-token", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    })).rejects.toMatchObject({ name: "BuyerQuoteOfferSelectionConflictError" });
  });
});
