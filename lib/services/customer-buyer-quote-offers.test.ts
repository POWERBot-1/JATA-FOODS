import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lock: vi.fn(), fresh: vi.fn() }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  lockBuyerAuthorization: mocks.lock,
  assertBuyerAuthorizationFresh: mocks.fresh,
}));
import { listBuyerQuoteOffers } from "@/lib/services/customer-buyer-quote-offers";

const now = new Date("2026-12-02T12:00:00.000Z");
const authorization = {
  tenant: { id: "tenant-1", buyerId: "buyer-1" },
  principal: { id: "principal-1" },
  membership: { id: "membership-1" },
  checkedAt: now,
};

function database() {
  const tx = {
    buyerQuoteRequest: { findFirst: vi.fn().mockResolvedValue({
      id: "request-id", requestNumber: "JQR-1234567890ABCDEF", status: "SUBMITTED", currency: "KES",
      lines: [{ productId: "product-1", quantity: { equals: () => true } }],
    }) },
    buyerQuoteOfferSelection: { findUnique: vi.fn().mockResolvedValue(null) },
    supplierQuoteOffer: { findMany: vi.fn().mockResolvedValue([{
      offerNumber: "JSO-0123456789ABCDEF", currency: "KES", subtotal: { toFixed: () => "2400.00" },
      submittedAt: now, validUntil: new Date("2026-12-10T00:00:00Z"),
      supplier: { legalName: "Supplier Legal Ltd", tradingName: "Fresh Farms", county: "Kiambu", locality: "Ruiru" },
      lines: [{ productId: "product-1", productName: "Tomatoes", productSku: "TOM-1", baseUnit: "KG",
        quantity: { equals: () => true, toString: () => "20" }, unitPrice: { toFixed: () => "120.00" },
        lineTotal: { toFixed: () => "2400.00" }, minimumOrderQty: { toString: () => "5" },
        availableQuantity: { toString: () => "100" }, leadTimeHours: 12, currency: "KES" }],
    }]) },
  };
  return { tx, db: { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(tx)) } };
}

describe("buyer supplier quote comparison", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lock.mockResolvedValue(authorization);
    mocks.fresh.mockResolvedValue(now);
  });

  it("scopes the request to the authenticated tenant, buyer, principal and membership", async () => {
    const { db, tx } = database();
    const result = await listBuyerQuoteOffers(db as never, "opaque-session-token", "tenant-1", "JQR-1234567890ABCDEF");
    expect(tx.buyerQuoteRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        requestNumber: "JQR-1234567890ABCDEF", tenantId: "tenant-1", buyerId: "buyer-1",
        principalId: "principal-1", membershipId: "membership-1",
      },
    }));
    expect(result.offers).toHaveLength(1);
    expect(result.offers[0]).toMatchObject({
      supplierName: "Fresh Farms", supplierLocation: "Ruiru, Kiambu",
      subtotal: "2400.00", lines: [{ productName: "Tomatoes", unitPrice: "120.00", quantity: "20" }],
    });
    expect(JSON.stringify(result)).not.toContain("supplierId");
    expect(JSON.stringify(result)).not.toContain("buyerId");
  });

  it("returns not found for requests outside the buyer scope without querying offers", async () => {
    const { db, tx } = database();
    tx.buyerQuoteRequest.findFirst.mockResolvedValueOnce(null);
    await expect(listBuyerQuoteOffers(db as never, "opaque-session-token", "tenant-1", "JQR-1234567890ABCDEF"))
      .rejects.toMatchObject({ name: "BuyerQuoteRequestNotFoundError" });
    expect(tx.supplierQuoteOffer.findMany).not.toHaveBeenCalled();
  });

  it("returns the buyer-scoped selection receipt without exposing internal identifiers", async () => {
    const { db, tx } = database();
    tx.buyerQuoteOfferSelection.findUnique.mockResolvedValueOnce({
      selectionNumber: "JQS-0123456789ABCDEF",
      status: "PENDING_REVIEW",
      currency: "KES",
      subtotal: { toFixed: () => "2400.00" },
      selectedAt: now,
      offer: { offerNumber: "JSO-0123456789ABCDEF" },
    });
    const result = await listBuyerQuoteOffers(db as never, "opaque-session-token", "tenant-1", "JQR-1234567890ABCDEF");
    expect(result.selection).toEqual({
      selectionNumber: "JQS-0123456789ABCDEF",
      status: "PENDING_REVIEW",
      currency: "KES",
      subtotal: "2400.00",
      selectedAt: now.toISOString(),
      offerNumber: "JSO-0123456789ABCDEF",
    });
    expect(tx.buyerQuoteOfferSelection.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { requestId: "request-id" },
    }));
    expect(JSON.stringify(result)).not.toContain("tenantId");
    expect(JSON.stringify(result)).not.toContain("principalId");
  });

  it("filters out expired, withdrawn, non-KES and unapproved supplier offers", async () => {
    const { db, tx } = database();
    await listBuyerQuoteOffers(db as never, "opaque-session-token", "tenant-1", "JQR-1234567890ABCDEF");
    expect(tx.supplierQuoteOffer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: "SUBMITTED", currency: "KES", validUntil: { gt: now },
        supplier: { status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: { gt: now } },
      }),
    }));
  });
});
