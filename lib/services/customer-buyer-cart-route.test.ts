import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { CustomerStepUpRequiredError } from "./customer-step-up";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
  trusted: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-buyer-cart", () => ({
  getBuyerCart: mocks.get,
  setBuyerCartLine: mocks.set,
  removeBuyerCartLine: mocks.remove,
  BuyerCartInputError: class BuyerCartInputError extends Error {},
  BuyerCartProductUnavailableError: class BuyerCartProductUnavailableError extends Error {},
  BuyerCartVersionConflictError: class BuyerCartVersionConflictError extends Error {},
}));
vi.mock("@/lib/services/buyer-authorization-transaction", () => ({
  BuyerAuthorizationRejectedError: class BuyerAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
  hasCustomerJsonContentType: () => true,
  readCustomerJson: async (request: Request) => await request.json(),
  hasTrustedCustomerOrigin: mocks.trusted,
}));
import { DELETE, GET, POST } from "@/app/api/customer/cart/route";

describe("customer cart route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.get.mockResolvedValue({ cartId: null, version: 0, lines: [] });
    mocks.set.mockResolvedValue({ cartId: "cart-1", version: 1 });
    mocks.remove.mockResolvedValue({ cartId: "cart-1", version: 2 });
  });

  it("requires a session and tenant scope to read a cart", async () => {
    const noSession = await GET(new NextRequest("https://foods.example/api/customer/cart?tenantId=tenant-1"));
    expect(noSession.status).toBe(401);
    const noTenant = await GET(new NextRequest("https://foods.example/api/customer/cart", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(noTenant.status).toBe(400);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("scopes cart reads to the explicit tenant and opaque session", async () => {
    const response = await GET(new NextRequest("https://foods.example/api/customer/cart?tenantId=tenant-1", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(response.status).toBe(200);
    expect(mocks.get).toHaveBeenCalledWith({}, "opaque-token", "tenant-1");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects untrusted write origins before reading the request body", async () => {
    mocks.trusted.mockReturnValue(false);
    const response = await POST(new NextRequest("https://foods.example/api/customer/cart", { method: "POST" }));
    expect(response.status).toBe(403);
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("rejects mutations without an expected cart version", async () => {
    const response = await POST(new NextRequest("https://foods.example/api/customer/cart", {
      method: "POST",
      headers: { origin: "https://foods.example", cookie: "jata_customer_session=opaque-token", "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "tenant-1", productId: "product-1", quantity: 2 }),
    }));
    expect(response.status).toBe(400);
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("returns a dedicated response when a cart mutation needs secure reauthentication", async () => {
    mocks.set.mockRejectedValueOnce(new CustomerStepUpRequiredError());
    const response = await POST(new NextRequest("https://foods.example/api/customer/cart", {
      method: "POST",
      headers: { origin: "https://foods.example", cookie: "jata_customer_session=opaque-token", "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "tenant-1", productId: "product-1", quantity: 2, expectedVersion: 0 }),
    }));
    expect(response.status).toBe(428);
    expect(await response.json()).toEqual({ error: "Recent customer reauthentication is required", code: "STEP_UP_REQUIRED" });
  });

  it("passes an explicitly versioned quantity replacement to the scoped service", async () => {
    const response = await POST(new NextRequest("https://foods.example/api/customer/cart", {
      method: "POST",
      headers: { origin: "https://foods.example", cookie: "jata_customer_session=opaque-token", "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "tenant-1", productId: "product-1", quantity: 2, expectedVersion: 0 }),
    }));
    expect(response.status).toBe(200);
    expect(mocks.set).toHaveBeenCalledWith({}, "opaque-token", {
      tenantId: "tenant-1", productId: "product-1", quantity: 2, expectedVersion: 0,
    });
  });

  it("passes a versioned delete only to the scoped service", async () => {
    const response = await DELETE(new NextRequest("https://foods.example/api/customer/cart", {
      method: "DELETE",
      headers: { origin: "https://foods.example", cookie: "jata_customer_session=opaque-token", "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "tenant-1", lineId: "line-1", expectedVersion: 4 }),
    }));
    expect(response.status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith({}, "opaque-token", {
      tenantId: "tenant-1", lineId: "line-1", expectedVersion: 4,
    });
  });
});
