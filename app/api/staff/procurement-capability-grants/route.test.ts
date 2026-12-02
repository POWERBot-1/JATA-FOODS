import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  verified: vi.fn(),
  trusted: vi.fn(),
  change: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({
  STAFF_SESSION_COOKIE: "jata_staff_session",
  getVerifiedStaffPrincipal: mocks.verified,
  hasTrustedRequestOrigin: mocks.trusted,
}));
vi.mock("@/lib/services/procurement-capability-grants", () => ({
  changeProcurementReviewCapability: mocks.change,
  ProcurementCapabilityGrantRejectedError: class ProcurementCapabilityGrantRejectedError extends Error {},
}));
import { POST } from "@/app/api/staff/procurement-capability-grants/route";

function request(body: unknown, cookie = "jata_staff_session=" + "a".repeat(43)) {
  return new NextRequest("https://foods.example/api/staff/procurement-capability-grants", {
    method: "POST",
    headers: { origin: "https://foods.example", "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
}
const verified = {
  session: { id: "session-owner", staffUserId: "owner-1", commerceVersion: 4 },
  principal: { subject: "owner-1", role: "OWNER", status: "ACTIVE", authenticated: true, mfaVerified: true },
};

describe("staff procurement capability grant route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.verified.mockResolvedValue(verified);
    mocks.change.mockResolvedValue({
      targetStaffUserId: "procurement-1", capability: "PROCUREMENT_REVIEW",
      action: "GRANT", commerceVersion: 8, changed: true,
    });
  });

  it("requires a trusted origin and verified staff session", async () => {
    mocks.trusted.mockReturnValue(false);
    expect((await POST(request({}))).status).toBe(403);
    mocks.trusted.mockReturnValue(true);
    mocks.verified.mockResolvedValue(null);
    expect((await POST(request({}))).status).toBe(401);
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("rejects malformed and unknown fields", async () => {
    expect((await POST(request({ targetStaffUserId: "p1", action: "GRANT", expectedVersion: 0, reasonCode: "OTHER", extra: true }))).status).toBe(400);
    expect((await POST(request({ targetStaffUserId: "p1", action: "GRANT", expectedVersion: -1, reasonCode: "OTHER" }))).status).toBe(400);
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("passes only the cookie session and validated grant intent to the transaction service", async () => {
    const response = await POST(request({
      targetStaffUserId: "procurement-1", action: "GRANT", expectedVersion: 7, reasonCode: "ROLE_ASSIGNMENT",
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changed: true, capability: "PROCUREMENT_REVIEW", commerceVersion: 8 });
    expect(mocks.change).toHaveBeenCalledWith({}, expect.objectContaining({
      sessionToken: "a".repeat(43), sessionId: "session-owner", actorStaffUserId: "owner-1",
      actorCommerceVersion: 4, targetStaffUserId: "procurement-1", action: "GRANT",
      expectedVersion: 7, reasonCode: "ROLE_ASSIGNMENT",
    }));
  });

  it("does not disclose grant failures", async () => {
    mocks.change.mockRejectedValue(new Error("internal database details"));
    const response = await POST(request({
      targetStaffUserId: "procurement-1", action: "REVOKE", expectedVersion: 8, reasonCode: "ACCESS_REMOVAL",
    }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ changed: false });
  });
});
