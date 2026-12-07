import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ getOrders: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-http-auth", () => ({ CUSTOMER_SESSION_COOKIE: "jata_customer_session" }));
vi.mock("@/lib/services/buyer-authorization-transaction", () => {
  class BuyerAuthorizationRejectedError extends Error {}
  return { BuyerAuthorizationRejectedError };
});
vi.mock("@/lib/services/customer-buyer-orders", () => {
  class BuyerOrderAccessError extends Error {
    constructor(readonly code: "NOT_FOUND" | "UNAVAILABLE") { super("Buyer order is unavailable"); }
  }
  return { BuyerOrderAccessError, getBuyerOrders: mocks.getOrders };
});

import { GET } from "@/app/api/customer/orders/route";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { BuyerOrderAccessError } from "@/lib/services/customer-buyer-orders";

const ORDER_LIST = [{ orderNumber: "JCO-TEST-001", status: "DISPATCHED", currency: "KES", total: "1250.00", deliveries: [] }];

describe("customer order history route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOrders.mockResolvedValue(ORDER_LIST);
  });

  it("requires the customer session cookie before looking up orders", async () => {
    const response = await GET(new NextRequest("https://jata.example/api/customer/orders?tenantId=tenant-1"));
    expect(response.status).toBe(401);
    expect(mocks.getOrders).not.toHaveBeenCalled();
  });

  it("validates tenant scope and delegates all access decisions to the protected service", async () => {
    const response = await GET(new NextRequest("https://jata.example/api/customer/orders?tenantId=tenant-1", {
      headers: { cookie: "jata_customer_session=opaque-session" },
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ orders: ORDER_LIST });
    expect(mocks.getOrders).toHaveBeenCalledWith({}, "opaque-session", "tenant-1", undefined);

    const invalid = await GET(new NextRequest("https://jata.example/api/customer/orders" , {
      headers: { cookie: "jata_customer_session=opaque-session" },
    }));
    expect(invalid.status).toBe(400);
    expect(mocks.getOrders).toHaveBeenCalledOnce();
  });

  it("does not disclose orders when buyer authorization or order lookup fails", async () => {
    mocks.getOrders.mockRejectedValueOnce(new BuyerAuthorizationRejectedError());
    const request = () => new NextRequest("https://jata.example/api/customer/orders?tenantId=tenant-1", {
      headers: { cookie: "jata_customer_session=opaque-session" },
    });
    const forbidden = await GET(request());
    expect(forbidden.status).toBe(403);

    mocks.getOrders.mockRejectedValueOnce(new BuyerOrderAccessError("NOT_FOUND"));
    const missing = await GET(request());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Order not found" });
  });
});
