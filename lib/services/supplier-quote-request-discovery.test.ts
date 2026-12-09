import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ capacity: vi.fn(), canQuote: vi.fn() }));
vi.mock("@/lib/services/supplier-capacity", () => ({ assertOfferCapacityLedger: mocks.capacity }));
vi.mock("@/lib/services/supplier-quote-offers", () => ({ supplierCanQuoteRequestedQuantity: mocks.canQuote }));
import { listSupplierQuoteRequests, SupplierQuoteRequestDiscoveryRejectedError } from "@/lib/services/supplier-quote-request-discovery";

const now = new Date("2026-12-02T12:00:00.000Z");
const session = {
  id: "session-1", principalId: "principal-1", supplierId: "supplier-1", assurance: "MFA_VERIFIED",
  membership: { membershipId: "membership-1", capabilities: ["OFFER_READ"], role: "SUPPLIER_ADMIN" },
};
function database(overrides: Record<string, unknown> = {}) {
  const tx = {
    $queryRaw: vi.fn()
      .mockResolvedValueOnce([{ id: "session-1" }])
      .mockResolvedValueOnce([{ id: "principal-1" }])
      .mockResolvedValueOnce([{ id: "supplier-1" }])
      .mockResolvedValueOnce([{ id: "membership-1" }])
      .mockResolvedValueOnce([{ now }]),
    commerceSession: { findUnique: vi.fn().mockResolvedValue({
      id: "session-1", principalId: "principal-1", assurance: "MFA_VERIFIED", expiresAt: new Date("2027-01-01T00:00:00Z"),
      revokedAt: null, rotatedAt: null, authenticatedAt: new Date("2026-11-30T00:00:00Z"),
    }) },
    commercePrincipal: { findUnique: vi.fn().mockResolvedValue({
      id: "principal-1", kind: "SUPPLIER", status: "ACTIVE", revokedAt: null, suspendedAt: null,
    }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({
      id: "supplier-1", status: "APPROVED", foodSafetyVerified: true,
      foodSafetyValidUntil: new Date("2027-01-01T00:00:00Z"),
    }) },
    supplierMembership: { findUnique: vi.fn().mockResolvedValue({
      id: "membership-1", supplierId: "supplier-1", principalId: "principal-1",
      status: "ACTIVE", expiresAt: null, revokedAt: null, approvedAt: new Date("2026-01-01T00:00:00Z"),
      approvalRef: "OWNER-APPROVAL-1", capabilities: ["OFFER_READ"],
    }) },
    supplierProduct: { findMany: vi.fn().mockResolvedValue([{
      id: "supplier-product-1", productId: "product-1", unitCost: { toFixed: () => "120.00" },
      currency: "KES", available: true, availableQuantity: { toString: () => "100" },
      capacityQuantity: null, allocatedQuantity: { toString: () => "0" },
      minimumOrderQty: { toString: () => "5" }, leadTimeHours: 12, coldChainCapable: true,
      lastAvailabilityConfirmedAt: now, priceValidUntil: new Date("2026-12-10T00:00:00Z"),
      product: { requiresColdChain: false },
    }]) },
    buyerQuoteRequest: { findMany: vi.fn().mockResolvedValue([{
      requestNumber: "JQR-1234567890ABCDEF", submittedAt: now, currency: "KES",
      // No buyer identifiers or delivery addresses are queried or returned.
      lines: [{ productId: "product-1", productName: "Tomatoes", productSku: "TOM-1",
        baseUnit: "KG", quantity: { toString: () => "20" }, minimumQty: { toString: () => "2" },
        currency: "KES", product: { status: "ACTIVE", requiresColdChain: false } }],
    }]) },
    ...overrides,
  };
  return { tx, db: { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(tx)) } };
}

describe("supplier quote request discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.capacity.mockResolvedValue({ remaining: { toString: () => "80" }, issues: [] });
    mocks.canQuote.mockReturnValue(true);
  });

  it("returns only eligible matching lines and does not expose buyer identity", async () => {
    const { db, tx } = database();
    const result = await listSupplierQuoteRequests(db as never, session as never);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      requestNumber: "JQR-1234567890ABCDEF", currency: "KES", matchingLineCount: 1,
      matchingLines: [{ productName: "Tomatoes", quantity: "20", supplierUnitPrice: "120.00" }],
    });
    expect(JSON.stringify(result)).not.toContain("buyerId");
    expect(JSON.stringify(result)).not.toContain("principalId");
    expect(JSON.stringify(result)).not.toContain("deliveryAddress");
    expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
    expect(tx.buyerQuoteRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: { in: ["SUBMITTED", "UNDER_REVIEW"] },
        supplierOffers: { none: { supplierId: "supplier-1" } },
      }),
      take: 100,
    }));
  });

  it("fails closed when supplier membership is no longer active or lacks OFFER_READ", async () => {
    const { db, tx } = database();
    tx.supplierMembership.findUnique.mockResolvedValueOnce({
      id: "membership-1", supplierId: "supplier-1", principalId: "principal-1",
      status: "SUSPENDED", capabilities: ["OFFER_READ"],
    });
    await expect(listSupplierQuoteRequests(db as never, session as never))
      .rejects.toBeInstanceOf(SupplierQuoteRequestDiscoveryRejectedError);
    expect(tx.buyerQuoteRequest.findMany).not.toHaveBeenCalled();
  });

  it("fails closed when the resolved session assurance no longer matches current database state", async () => {
    const { db, tx } = database();
    tx.commerceSession.findUnique.mockResolvedValueOnce({
      id: "session-1", principalId: "principal-1", assurance: "PASSWORDLESS_VERIFIED",
      expiresAt: new Date("2027-01-01T00:00:00Z"), revokedAt: null, rotatedAt: null,
      authenticatedAt: new Date("2026-11-30T00:00:00Z"),
    });

    await expect(listSupplierQuoteRequests(db as never, session as never))
      .rejects.toBeInstanceOf(SupplierQuoteRequestDiscoveryRejectedError);
    expect(tx.supplierProduct.findMany).not.toHaveBeenCalled();
    expect(tx.buyerQuoteRequest.findMany).not.toHaveBeenCalled();
  });

  it("does not advertise requests when the supplier has no active catalogue products", async () => {
    const { db, tx } = database();
    tx.supplierProduct.findMany.mockResolvedValueOnce([]);
    const result = await listSupplierQuoteRequests(db as never, session as never);
    expect(result.requests).toEqual([]);
    expect(tx.buyerQuoteRequest.findMany).not.toHaveBeenCalled();
  });

  it("omits catalogue lines with a broken capacity ledger", async () => {
    const { db } = database();
    mocks.capacity.mockRejectedValueOnce(new Error("capacity mismatch"));
    const result = await listSupplierQuoteRequests(db as never, session as never);
    expect(result.requests).toEqual([]);
  });
});
