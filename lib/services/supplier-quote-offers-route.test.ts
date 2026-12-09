import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), submit: vi.fn(), trusted: vi.fn(), supported: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/supplier-commerce-sessions", () => ({
  resolveSupplierCommerceSession: mocks.resolve,
  SUPPLIER_SESSION_COOKIE: "jata_supplier_session",
}));
vi.mock("@/lib/services/supplier-quote-offers", () => ({
  submitSupplierQuoteOffer: mocks.submit,
  SupplierQuoteOfferConflictError: class SupplierQuoteOfferConflictError extends Error {},
  SupplierQuoteOfferRejectedError: class SupplierQuoteOfferRejectedError extends Error {},
}));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.trusted }));
vi.mock("@/lib/services/supplier-workspace-api-availability", () => ({
  isSupplierCommerceAuthenticationSupported: mocks.supported,
}));
import { POST } from "@/app/api/supplier/workspace/quote-requests/[requestNumber]/offers/route";

const params = { params: Promise.resolve({ requestNumber: "JQR-1234567890ABCDEF" }) };
const request = (body = JSON.stringify({ validUntil: "2026-12-10T12:00:00.000Z" })) =>
  new NextRequest("https://foods.example/api/supplier/workspace/quote-requests/JQR-1234567890ABCDEF/offers", {
    method: "POST",
    headers: { origin: "https://foods.example", cookie: "jata_supplier_session=opaque-token", "content-type": "application/json" },
    body,
  });

describe("supplier quote offer route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.supported.mockReturnValue(true);
    mocks.resolve.mockResolvedValue({ id: "session-1", supplierId: "supplier-1", membership: { capabilities: ["OFFER_WRITE"] } });
    mocks.submit.mockResolvedValue({ offerNumber: "JSO-0123456789ABCDEF", lineCount: 2, currency: "KES", subtotal: "2400.00" });
  });

  it("fails closed before origin or session checks when supplier authentication is unsupported", async () => {
    mocks.supported.mockReturnValue(false);
    const response = await POST(request(), params);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.trusted).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("rejects untrusted origins before resolving supplier identity", async () => {
    mocks.trusted.mockReturnValue(false);
    const response = await POST(request(), params);
    expect(response.status).toBe(403);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("requires an eligible supplier session and OFFER_WRITE capability", async () => {
    mocks.resolve.mockResolvedValueOnce(null);
    expect((await POST(request(), params)).status).toBe(401);
    mocks.resolve.mockResolvedValueOnce({ id: "session-1", membership: { capabilities: ["OFFER_READ"] } });
    expect((await POST(request(), params)).status).toBe(403);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("submits only the request number and bounded validity through the service", async () => {
    const response = await POST(request(), params);
    expect(response.status).toBe(201);
    expect(mocks.submit).toHaveBeenCalledWith({}, expect.objectContaining({
      requestNumber: "JQR-1234567890ABCDEF", validUntil: "2026-12-10T12:00:00.000Z",
    }));
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects invalid content types and malformed bodies", async () => {
    const wrongType = new NextRequest("https://foods.example/api/supplier/workspace/quote-requests/JQR-1234567890ABCDEF/offers", {
      method: "POST", headers: { origin: "https://foods.example", "content-type": "text/plain" }, body: "x",
    });
    expect((await POST(wrongType, params)).status).toBe(415);
    expect((await POST(request("{"), params)).status).toBe(400);
  });

  it("returns a conflict when a supplier has already submitted an offer", async () => {
    const Conflict = (await import("@/lib/services/supplier-quote-offers")).SupplierQuoteOfferConflictError;
    mocks.submit.mockRejectedValueOnce(new Conflict());
    expect((await POST(request(), params)).status).toBe(409);
  });
});
