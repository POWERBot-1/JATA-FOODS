import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  list: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/commerce-sessions", () => ({
  resolveCommerceSession: mocks.resolve,
}));
vi.mock("@/lib/services/customer-buyer-context", () => ({
  listCustomerBuyerContexts: mocks.list,
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
}));

import { GET } from "@/app/api/customer/buyer-context/route";

describe("customer buyer context route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue(null);
    mocks.list.mockResolvedValue([]);
  });

  it("rejects unauthenticated requests without querying memberships", async () => {
    const response = await GET(new NextRequest("https://foods.example/api/customer/buyer-context"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ authenticated: false, buyers: [] });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("queries memberships only for the principal in the verified session", async () => {
    mocks.resolve.mockResolvedValue({
      id: "session-internal",
      principalId: "verified-principal",
      expiresAt: new Date("2026-12-02T10:00:00Z"),
      assurance: "OIDC_VERIFIED",
    });
    mocks.list.mockResolvedValue([{
      tenantId: "tenant-1",
      buyerName: "Example Buyer Limited",
      tradingName: "Example Buyer",
      buyerStatus: "ACTIVE",
      tenantStatus: "ACTIVE",
      membershipStatus: "ACTIVE",
      role: "BUYER_BUYER",
      capabilities: ["CATALOGUE_READ"],
      expiresAt: null,
    }]);
    const request = new NextRequest("https://foods.example/api/customer/buyer-context", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    });
    const response = await GET(request);
    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({}, "verified-principal");
    expect(await response.json()).toEqual({
      authenticated: true,
      buyers: [{
        tenantId: "tenant-1",
        buyerName: "Example Buyer Limited",
        tradingName: "Example Buyer",
        buyerStatus: "ACTIVE",
        tenantStatus: "ACTIVE",
        membershipStatus: "ACTIVE",
        role: "BUYER_BUYER",
        capabilities: ["CATALOGUE_READ"],
        expiresAt: null,
      }],
    });
  });

  it("fails closed if session or membership storage is unavailable", async () => {
    mocks.resolve.mockRejectedValue(new Error("database unavailable"));
    const sessionFailure = await GET(new NextRequest("https://foods.example/api/customer/buyer-context"));
    expect(sessionFailure.status).toBe(503);

    mocks.resolve.mockResolvedValue({ principalId: "verified-principal" });
    mocks.list.mockRejectedValue(new Error("database unavailable"));
    const membershipFailure = await GET(new NextRequest("https://foods.example/api/customer/buyer-context"));
    expect(membershipFailure.status).toBe(503);
    expect(await membershipFailure.json()).toEqual({ authenticated: false, buyers: [] });
  });
});
