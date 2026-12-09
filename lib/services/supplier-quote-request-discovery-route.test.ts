import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/supplier-commerce-sessions", () => ({
  resolveSupplierCommerceSession: mocks.resolve,
  SUPPLIER_SESSION_COOKIE: "jata_supplier_session",
}));
vi.mock("@/lib/services/supplier-quote-request-discovery", () => ({
  listSupplierQuoteRequests: mocks.list,
  SupplierQuoteRequestDiscoveryRejectedError: class SupplierQuoteRequestDiscoveryRejectedError extends Error {},
}));
import { GET } from "@/app/api/supplier/workspace/quote-requests/route";

function request() {
  return new NextRequest("https://foods.example/api/supplier/workspace/quote-requests", {
    headers: { cookie: "jata_supplier_session=opaque-token" },
  });
}

describe("supplier quote request discovery route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ id: "s1", membership: { capabilities: ["OFFER_READ"] } });
    mocks.list.mockResolvedValue({ requests: [], limit: 50 });
  });

  it("fails closed before resolving sessions until a supported supplier login flow exists", async () => {
    const response = await GET(request());
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });
});
