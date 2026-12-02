import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ select: vi.fn(), trusted: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-buyer-quote-requests", () => ({
  BuyerQuoteRequestInputError: class BuyerQuoteRequestInputError extends Error {},
  BuyerQuoteRequestNotFoundError: class BuyerQuoteRequestNotFoundError extends Error {},
}));
vi.mock("@/lib/services/customer-buyer-quote-offer-selection", () => ({
  selectBuyerQuoteOffer: mocks.select,
  BuyerQuoteOfferSelectionConflictError: class BuyerQuoteOfferSelectionConflictError extends Error {},
  BuyerQuoteOfferSelectionRejectedError: class BuyerQuoteOfferSelectionRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-http-auth", () => ({ CUSTOMER_SESSION_COOKIE: "jata_customer_session" }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.trusted }));
import { POST } from "@/app/api/customer/quote-requests/[requestNumber]/offers/[offerNumber]/select/route";

const params = { params: Promise.resolve({
  requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
}) };
function request(cookie = "jata_customer_session=opaque") {
  return new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF/offers/JSO-0123456789ABCDEF/select?tenantId=tenant-1", {
    method: "POST", headers: { origin: "https://foods.example", cookie },
  });
}

describe("buyer offer selection route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.select.mockResolvedValue({
      selectionNumber: "JQS-0123456789ABCDEF", status: "PENDING_REVIEW",
      currency: "KES", subtotal: "2400.00", replayed: false,
    });
  });

  it("rejects untrusted origin and missing customer session", async () => {
    mocks.trusted.mockReturnValue(false);
    expect((await POST(request(), params)).status).toBe(403);
    mocks.trusted.mockReturnValue(true);
    expect((await POST(request(""), params)).status).toBe(401);
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("submits a selection for review and uses 202 for the first submission", async () => {
    const response = await POST(request(), params);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ selected: true, status: "PENDING_REVIEW" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.select).toHaveBeenCalledWith({}, "opaque", {
      tenantId: "tenant-1", requestNumber: "JQR-1234567890ABCDEF", offerNumber: "JSO-0123456789ABCDEF",
    });
  });
});
