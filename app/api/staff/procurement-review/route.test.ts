import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  verified: vi.fn(), trusted: vi.fn(), lock: vi.fn(), decide: vi.fn(), transaction: vi.fn(),
  findMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { $transaction: mocks.transaction } }));
vi.mock("@/lib/services/staff-http-auth", () => ({
  STAFF_SESSION_COOKIE: "jata_staff_session",
  getVerifiedStaffPrincipal: mocks.verified,
  hasTrustedRequestOrigin: mocks.trusted,
}));
vi.mock("@/lib/services/staff-authorization-transaction", () => ({ lockStaffAuthorization: mocks.lock }));
vi.mock("@/lib/services/procurement-review-decisions", () => ({
  decideBuyerQuoteOffer: mocks.decide,
  ProcurementReviewRejectedError: class ProcurementReviewRejectedError extends Error {
    constructor(public code: "UNAVAILABLE" | "CONFLICT" | "INVALID") { super("blocked"); }
  },
}));
import { GET, POST } from "@/app/api/staff/procurement-review/route";

const verified = { session: { id: "staff-session", staffUserId: "staff-1", commerceVersion: 3 } };
const token = "s".repeat(43);
function request(method: "GET" | "POST", body?: unknown, cookie = `jata_staff_session=${token}`) {
  return new NextRequest("https://foods.example/api/staff/procurement-review", {
    method, headers: { origin: "https://foods.example", cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("procurement review route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.verified.mockResolvedValue(verified);
    mocks.lock.mockResolvedValue({ staffUserId: "staff-1" });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({ buyerQuoteOfferSelection: { findMany: mocks.findMany } }));
    mocks.findMany.mockResolvedValue([]);
    mocks.decide.mockResolvedValue({ decision: "APPROVED", decisionNumber: "PRD-123", decidedAt: new Date(), idempotent: false });
  });

  it("denies queue access without trusted origin or staff session", async () => {
    mocks.trusted.mockReturnValue(false);
    expect((await GET(request("GET"))).status).toBe(403);
    mocks.trusted.mockReturnValue(true);
    mocks.verified.mockResolvedValue(null);
    expect((await GET(request("GET"))).status).toBe(401);
  });

  it("locks canonical review authority before reading the queue", async () => {
    expect((await GET(request("GET"))).status).toBe(200);
    expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), {
      sessionToken: token, sessionId: "staff-session", staffUserId: "staff-1", staffVersion: 3,
    }, "PROCUREMENT_REVIEW");
  });

  it("rejects unknown fields and client-supplied reviewer identity", async () => {
    const response = await POST(request("POST", {
      selectionId: "selection-1", decision: "APPROVED", reasonCode: "OTHER", reviewerStaffUserId: "attacker",
    }));
    expect(response.status).toBe(400);
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it("passes only validated decision intent and server-derived staff authorization", async () => {
    const response = await POST(request("POST", {
      selectionId: "selection-1", decision: "APPROVED", reasonCode: "PRICE_AND_TERMS_ACCEPTABLE",
    }));
    expect(response.status).toBe(200);
    expect(mocks.decide).toHaveBeenCalledWith(expect.anything(), {
      authorization: { sessionToken: token, sessionId: "staff-session", staffUserId: "staff-1", staffVersion: 3 },
      selectionId: "selection-1", decision: "APPROVED", reasonCode: "PRICE_AND_TERMS_ACCEPTABLE",
      explanation: undefined,
    });
  });

  it("maps stale or conflicting decisions to non-disclosing responses", async () => {
    mocks.decide.mockRejectedValue(new (await import("@/lib/services/procurement-review-decisions")).ProcurementReviewRejectedError("CONFLICT"));
    const response = await POST(request("POST", {
      selectionId: "selection-1", decision: "REJECTED", reasonCode: "OTHER",
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ decided: false, code: "CONFLICT" });
  });
});
