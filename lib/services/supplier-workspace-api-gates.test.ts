import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  supplierSession: vi.fn(), staffSession: vi.fn(), trustedOrigin: vi.fn(), permission: vi.fn(),
  proposalSubmit: vi.fn(), proposalReview: vi.fn(), proposalList: vi.fn(),
  quoteDiscovery: vi.fn(), quoteOffer: vi.fn(), ownedOffer: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/domain/authorization", () => ({ hasStaffPermission: mocks.permission }));
vi.mock("@/lib/services/staff-http-auth", () => ({
  getVerifiedStaffPrincipal: mocks.staffSession, hasTrustedRequestOrigin: mocks.trustedOrigin,
  STAFF_SESSION_COOKIE: "jata_staff_session",
}));
vi.mock("@/lib/services/staff-authorization-transaction", () => ({
  StaffAuthorizationRejectedError: class StaffAuthorizationRejectedError extends Error {},
}));
vi.mock("@/lib/services/supplier-commerce-sessions", () => ({
  resolveSupplierCommerceSession: mocks.supplierSession, SUPPLIER_SESSION_COOKIE: "jata_supplier_session",
}));
vi.mock("@/lib/services/supplier-product-proposals", () => ({
  submitSupplierProductProposal: mocks.proposalSubmit, reviewSupplierProductProposal: mocks.proposalReview,
  SupplierProductProposalRejectedError: class SupplierProductProposalRejectedError extends Error {},
}));
vi.mock("@/lib/services/supplier-quote-request-discovery", () => ({
  listSupplierQuoteRequests: mocks.quoteDiscovery,
  SupplierQuoteRequestDiscoveryRejectedError: class SupplierQuoteRequestDiscoveryRejectedError extends Error {},
}));
vi.mock("@/lib/services/supplier-quote-offers", () => ({
  submitSupplierQuoteOffer: mocks.quoteOffer,
  SupplierQuoteOfferConflictError: class SupplierQuoteOfferConflictError extends Error {},
  SupplierQuoteOfferRejectedError: class SupplierQuoteOfferRejectedError extends Error {},
}));
vi.mock("@/lib/services/upsert-supplier-owned-offer", () => ({
  upsertSupplierOwnedOffer: mocks.ownedOffer,
  SupplierOwnedOfferRejectedError: class SupplierOwnedOfferRejectedError extends Error {},
}));

import { GET as staffProposalGet, POST as staffProposalPost } from "@/app/api/staff/supplier-product-proposals/route";
import { GET as supplierProposalGet, POST as supplierProposalPost } from "@/app/api/supplier/workspace/product-proposals/route";
import { GET as supplierQuoteDiscoveryGet } from "@/app/api/supplier/workspace/quote-requests/route";
import { POST as supplierQuoteOfferPost } from "@/app/api/supplier/workspace/quote-requests/[requestNumber]/offers/route";
import { GET as supplierOffersGet, POST as supplierOffersPost } from "@/app/api/supplier/workspace/offers/route";
import { isSupplierCommerceAuthenticationSupported, isSupplierProductProposalSchemaReady } from "@/lib/services/supplier-workspace-api-availability";

function request(path: string, method = "GET") {
  const headers = new Headers({ origin: "https://foods.example", "content-type": "application/json" });
  if (method === "GET") return new NextRequest(`https://foods.example${path}`, { headers });
  return new NextRequest(`https://foods.example${path}`, { method, headers, body: JSON.stringify({}) });
}

function params(requestNumber = "JQR-1234567890ABCDEF") {
  return { params: Promise.resolve({ requestNumber }) };
}

describe("supplier workspace and proposal availability gates", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps proposal schema and supplier-login readiness explicitly closed", () => {
    expect(isSupplierProductProposalSchemaReady()).toBe(false);
    expect(isSupplierCommerceAuthenticationSupported()).toBe(false);
  });

  it("returns non-disclosing 404s before session resolution, authorization, or data access", async () => {
    const responses = await Promise.all([
      staffProposalGet(request("/api/staff/supplier-product-proposals")),
      staffProposalPost(request("/api/staff/supplier-product-proposals", "POST")),
      supplierProposalGet(request("/api/supplier/workspace/product-proposals")),
      supplierProposalPost(request("/api/supplier/workspace/product-proposals", "POST")),
      supplierQuoteDiscoveryGet(request("/api/supplier/workspace/quote-requests")),
      supplierQuoteOfferPost(request("/api/supplier/workspace/quote-requests/JQR-1234567890ABCDEF/offers", "POST"), params()),
      supplierOffersGet(request("/api/supplier/workspace/offers")),
      supplierOffersPost(request("/api/supplier/workspace/offers", "POST")),
    ]);

    expect(responses.map(response => response.status)).toEqual([404, 404, 404, 404, 404, 404, 404, 404]);
    expect(mocks.supplierSession).not.toHaveBeenCalled();
    expect(mocks.staffSession).not.toHaveBeenCalled();
    expect(mocks.permission).not.toHaveBeenCalled();
    expect(mocks.trustedOrigin).not.toHaveBeenCalled();
    expect(mocks.proposalSubmit).not.toHaveBeenCalled();
    expect(mocks.proposalReview).not.toHaveBeenCalled();
    expect(mocks.proposalList).not.toHaveBeenCalled();
    expect(mocks.quoteDiscovery).not.toHaveBeenCalled();
    expect(mocks.quoteOffer).not.toHaveBeenCalled();
    expect(mocks.ownedOffer).not.toHaveBeenCalled();
  });
});
