import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-buyer-quote-requests", () => ({
  BuyerQuoteRequestInputError: class BuyerQuoteRequestInputError extends Error {},
  BuyerQuoteRequestNotFoundError: class BuyerQuoteRequestNotFoundError extends Error {},
}));
vi.mock("@/lib/services/customer-buyer-quote-offers", () => ({ listBuyerQuoteOffers: mocks.list }));
vi.mock("@/lib/services/customer-http-auth", () => ({ CUSTOMER_SESSION_COOKIE: "jata_customer_session" }));
import { GET } from "@/app/api/customer/quote-requests/[requestNumber]/offers/route";

const params = { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) };
function request(url = "https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF/offers?tenantId=tenant-1", cookie = "jata_customer_session=opaque") {
  return new NextRequest(url, { headers: { cookie } });
}

describe("buyer quote offers route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockResolvedValue({ requestNumber: "JQR-1234567890ABCDEF", offers: [], offerCount: 0 });
  });

  it("requires a customer session and tenant scope", async () => {
    expect((await GET(request(undefined, ""), params)).status).toBe(401);
    expect((await GET(request("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF/offers"), params)).status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("returns private no-store offer comparison data", async () => {
    const response = await GET(request(), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.list).toHaveBeenCalledWith({}, "opaque", "tenant-1", "JQR-1234567890ABCDEF");
  });
});
