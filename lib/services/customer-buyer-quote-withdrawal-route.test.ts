import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ withdraw: vi.fn(), trusted: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-buyer-quote-withdrawal", () => ({
  withdrawBuyerQuoteRequest: mocks.withdraw,
  BuyerQuoteWithdrawalInputError: class BuyerQuoteWithdrawalInputError extends Error {},
  BuyerQuoteWithdrawalUnavailableError: class BuyerQuoteWithdrawalUnavailableError extends Error {},
}));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
  hasTrustedCustomerOrigin: mocks.trusted,
}));
import { POST } from "@/app/api/customer/quote-requests/[requestNumber]/withdraw/route";

describe("customer quote request withdrawal route", () => {
  it("rejects untrusted origin before service execution", async () => {
    mocks.trusted.mockReturnValue(false);
    const response = await POST(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF/withdraw?tenantId=t1", { method: "POST" }),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(response.status).toBe(403);
    expect(mocks.withdraw).not.toHaveBeenCalled();
  });

  it("requires customer session and tenant scope", async () => {
    mocks.trusted.mockReturnValue(true);
    const response = await POST(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF/withdraw", { method: "POST" }),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(response.status).toBe(401);
  });

  it("withdraws through the scoped authorization service", async () => {
    mocks.trusted.mockReturnValue(true);
    mocks.withdraw.mockResolvedValue({ requestNumber: "JQR-1234567890ABCDEF", status: "WITHDRAWN", replayed: false });
    const response = await POST(
      new NextRequest("https://foods.example/api/customer/quote-requests/JQR-1234567890ABCDEF/withdraw?tenantId=t1", {
        method: "POST", headers: { origin: "https://foods.example", cookie: "jata_customer_session=opaque-token" },
      }),
      { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.withdraw).toHaveBeenCalledWith({}, "opaque-token", "t1", "JQR-1234567890ABCDEF");
  });
});
