import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), trusted: vi.fn(), json: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-buyer-delivery-sites", () => ({
  listBuyerDeliverySites: mocks.list,
  createBuyerDeliverySite: mocks.create,
  BuyerDeliverySiteInputError: class BuyerDeliverySiteInputError extends Error {},
}));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
  hasCustomerJsonContentType: () => true,
  hasTrustedCustomerOrigin: mocks.trusted,
  readCustomerJson: mocks.json,
}));
import { GET, POST } from "@/app/api/customer/delivery-sites/route";

describe("customer delivery-site route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.json.mockResolvedValue({ label: "Shop", county: "Kajiado", locality: "Kitengela", addressText: "Block A" });
    mocks.list.mockResolvedValue([]);
    mocks.create.mockResolvedValue({ id: "site-1", label: "Shop", isActive: true });
  });

  it("requires a session and tenant scope for reads", async () => {
    expect((await GET(new NextRequest("https://foods.example/api/customer/delivery-sites?tenantId=t1"))).status).toBe(401);
    expect((await GET(new NextRequest("https://foods.example/api/customer/delivery-sites", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }))).status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("lists only through the authenticated server-side service", async () => {
    const response = await GET(new NextRequest("https://foods.example/api/customer/delivery-sites?tenantId=t1", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({}, "opaque-token", "t1");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects untrusted origins before reading a create body", async () => {
    mocks.trusted.mockReturnValue(false);
    const response = await POST(new NextRequest("https://foods.example/api/customer/delivery-sites?tenantId=t1", { method: "POST" }));
    expect(response.status).toBe(403);
    expect(mocks.json).not.toHaveBeenCalled();
  });

  it("creates a buyer-scoped site through the authorization service", async () => {
    const response = await POST(new NextRequest("https://foods.example/api/customer/delivery-sites?tenantId=t1", {
      method: "POST",
      headers: {
        origin: "https://foods.example", cookie: "jata_customer_session=opaque-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "Shop", county: "Kajiado", locality: "Kitengela", addressText: "Block A" }),
    }));
    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith({}, "opaque-token", "t1", expect.objectContaining({ label: "Shop" }));
  });
});
