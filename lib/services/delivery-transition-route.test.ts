import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ trusted: vi.fn(), principal: vi.fn(), transition: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({
  hasTrustedRequestOrigin: mocks.trusted, getVerifiedStaffPrincipal: mocks.principal,
}));
vi.mock("@/lib/services/transition-delivery", () => ({
  DeliveryTransitionRejectedError: class extends Error {}, transitionDelivery: mocks.transition,
}));
import { POST } from "../../app/api/staff/deliveries/[deliveryId]/transition/route";

const ctx = { params: Promise.resolve({ deliveryId: "delivery-1" }) };
const request = (body: unknown) => new NextRequest("https://example.invalid/api/staff/deliveries/delivery-1/transition", {
  method: "POST", headers: { "content-type": "application/json", "x-jata-delivery-tenant": "tenant-1" }, body: JSON.stringify(body),
});

describe("delivery transition HTTP boundary", () => {
  beforeEach(() => {
    enableDeliveryTestEnvironment({ mocked: true });
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.principal.mockResolvedValue({ principal: { role: "OPERATIONS" }, session: { staffUserId: "staff-1", id: "session-1", mfaVerifiedAt: new Date("2026-11-28T12:00:00Z") } });
    mocks.transition.mockResolvedValue({ assignmentId: "assignment-1", deliveryId: "delivery-1", status: "PICKED_UP", replayed: false });
  });
  it("rejects untrusted origins and unauthenticated or unauthorized users", async () => {
    mocks.trusted.mockReturnValueOnce(false);
    expect((await POST(request({}), ctx)).status).toBe(403);
    mocks.principal.mockResolvedValueOnce(null);
    expect((await POST(request({}), ctx)).status).toBe(401);
    mocks.principal.mockResolvedValueOnce({ principal: { role: "SUPPORT" } });
    expect((await POST(request({}), ctx)).status).toBe(403);
    expect(mocks.transition).not.toHaveBeenCalled();
  });
  it("requires explicit valid action inputs and binds the delivery path", async () => {
    expect((await POST(request({ assignmentId: "assignment-1", action: "COMPLETE", recipientAcknowledged: false }), ctx)).status).toBe(400);
    const result = await POST(request({ assignmentId: "assignment-1", action: "PICK_UP" }), ctx);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(mocks.transition).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: "tenant-1", deliveryId: "delivery-1", assignmentId: "assignment-1", actorStaffUserId: "staff-1", action: "PICK_UP" }));
    const missingTenant = new NextRequest("https://example.invalid/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assignmentId: "assignment-1", action: "PICK_UP" }) });
    expect((await POST(missingTenant, ctx)).status).toBe(400);
  });
});
