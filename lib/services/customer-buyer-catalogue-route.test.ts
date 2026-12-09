import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/marketplace-catalogue", () => ({ listBuyerMarketplaceProducts: mocks.list }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-http-auth", () => ({ CUSTOMER_SESSION_COOKIE: "jata_customer_session" }));
import { GET } from "@/app/api/customer/catalogue/route";

describe("authenticated buyer catalogue route", () => {
  it("requires a customer session and tenant scope", async () => {
    const noSession = await GET(new NextRequest("https://foods.example/api/customer/catalogue?tenantId=tenant-1"));
    expect(noSession.status).toBe(401);
    const noTenant = await GET(new NextRequest("https://foods.example/api/customer/catalogue", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(noTenant.status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("passes only session-derived access context and bounded catalogue filters", async () => {
    mocks.list.mockResolvedValueOnce({ items: [], page: 2, pageSize: 10, hasMore: false });
    const response = await GET(new NextRequest(
      "https://foods.example/api/customer/catalogue?tenantId=tenant-1&page=2&pageSize=10&search=tomato&category=vegetables",
      { headers: { cookie: "jata_customer_session=opaque-token" } },
    ));
    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({}, {
      tenantId: "tenant-1", sessionToken: "opaque-token", search: "tomato",
      categorySlug: "vegetables", page: 2, pageSize: 10,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects unbounded pagination before the database call", async () => {
    const response = await GET(new NextRequest(
      "https://foods.example/api/customer/catalogue?tenantId=tenant-1&pageSize=100",
      { headers: { cookie: "jata_customer_session=opaque-token" } },
    ));
    expect(response.status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });
});
