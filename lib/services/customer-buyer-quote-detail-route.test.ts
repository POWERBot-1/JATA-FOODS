import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-buyer-quote-requests", () => ({
  getBuyerQuoteRequest: mocks.get,
  BuyerQuoteRequestInputError: class BuyerQuoteRequestInputError extends Error {},
  BuyerQuoteRequestNotFoundError: class BuyerQuoteRequestNotFoundError extends Error {},
}));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
}));
import { GET } from "@/app/api/customer/quote-requests/[requestNumber]/route";

describe("customer quote request detail route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockResolvedValue({ requestNumber: "JQR-1234567890ABCDEF", status: "SUBMITTED", lines: [] });
  });

  it("requires a customer session and tenant scope", async () => {
    const noSession = await GET(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF"),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(noSession.status).toBe(401);
    const noTenant = await GET(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF", {
        headers: { cookie: "jata_customer_session=opaque-token" },
      }),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(noTenant.status).toBe(400);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("returns a scoped detail response with private caching disabled", async () => {
    const response = await GET(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF?tenantId=t1", {
        headers: { cookie: "jata_customer_session=opaque-token" },
      }),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.get).toHaveBeenCalledWith({}, "opaque-token", "t1", "JQR-1234567890ABCDEF");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("does not disclose another buyer's request when not found in scope", async () => {
    const NotFound = (await import("@/lib/services/customer-buyer-quote-requests")).BuyerQuoteRequestNotFoundError;
    mocks.get.mockRejectedValueOnce(new NotFound());
    const response = await GET(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF?tenantId=t1", {
        headers: { cookie: "jata_customer_session=opaque-token" },
      }),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Quote request not found" });
  });
});
