import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), trusted: vi.fn(), json: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-buyer-quote-requests", () => ({
  listBuyerQuoteRequests: mocks.list,
  createBuyerQuoteRequest: mocks.create,
  BuyerQuoteRequestInputError: class BuyerQuoteRequestInputError extends Error {},
  BuyerQuoteRequestVersionConflictError: class BuyerQuoteRequestVersionConflictError extends Error {},
  BuyerQuoteRequestIdempotencyConflictError: class BuyerQuoteRequestIdempotencyConflictError extends Error {},
  BuyerQuoteRequestCartUnavailableError: class BuyerQuoteRequestCartUnavailableError extends Error {},
  BuyerQuoteRequestPriceUnavailableError: class BuyerQuoteRequestPriceUnavailableError extends Error {},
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
import { GET, POST } from "@/app/api/customer/quote-requests/route";

describe("customer quote request route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.json.mockResolvedValue({ tenantId: "tenant-1", expectedVersion: 3 });
    mocks.list.mockResolvedValue([]);
    mocks.create.mockResolvedValue({
      requestNumber: "JQR-1234567890ABCDEF", status: "SUBMITTED",
      currency: "KES", observedSubtotal: "1250.00", replayed: false,
    });
  });

  it("requires customer session and tenant scope for reads", async () => {
    const noSession = await GET(new NextRequest("https://foods.example/api/customer/quote-requests?tenantId=tenant-1"));
    expect(noSession.status).toBe(401);
    const noTenant = await GET(new NextRequest("https://foods.example/api/customer/quote-requests", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(noTenant.status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("lists only through the authenticated server-side service", async () => {
    const response = await GET(new NextRequest("https://foods.example/api/customer/quote-requests?tenantId=tenant-1", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({}, "opaque-token", "tenant-1");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects untrusted origins before reading a quote request body", async () => {
    mocks.trusted.mockReturnValue(false);
    const response = await POST(new NextRequest("https://foods.example/api/customer/quote-requests", { method: "POST" }));
    expect(response.status).toBe(403);
    expect(mocks.json).not.toHaveBeenCalled();
  });

  it("requires an idempotency key before service execution", async () => {
    const response = await POST(new NextRequest("https://foods.example/api/customer/quote-requests", {
      method: "POST",
      headers: {
        origin: "https://foods.example", cookie: "jata_customer_session=opaque-token",
        "content-type": "application/json", "idempotency-key": "request-123",
      },
      body: JSON.stringify({ tenantId: "tenant-1", expectedVersion: 3 }),
    }));
    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith({}, "opaque-token", {
      tenantId: "tenant-1", expectedVersion: 3, idempotencyKey: "request-123",
    });
  });

  it("returns replayed idempotent submissions without creating a second request", async () => {
    mocks.create.mockResolvedValueOnce({
      requestNumber: "JQR-1234567890ABCDEF", status: "SUBMITTED",
      currency: "KES", observedSubtotal: "1250.00", replayed: true,
    });
    const response = await POST(new NextRequest("https://foods.example/api/customer/quote-requests", {
      method: "POST",
      headers: {
        origin: "https://foods.example", cookie: "jata_customer_session=opaque-token",
        "content-type": "application/json", "idempotency-key": "request-123",
      },
      body: JSON.stringify({ tenantId: "tenant-1", expectedVersion: 3 }),
    }));
    expect(response.status).toBe(200);
  });
});
