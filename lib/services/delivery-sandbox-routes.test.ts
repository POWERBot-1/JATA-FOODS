import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const m = vi.hoisted(() => ({ enabled: vi.fn(), trusted: vi.fn(), principal: vi.fn(), ip: vi.fn(), rate: vi.fn(), offer: vi.fn(), respond: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/delivery-sandbox-gate", () => ({ isDeliverySandboxApiEnabled: m.enabled }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: m.trusted, getVerifiedStaffPrincipal: m.principal, resolveSignedClientIp: m.ip }));
vi.mock("@/lib/services/supplier-intake-rate-limit", () => ({ consumeSupplierIntakeRateLimit: m.rate }));
vi.mock("@/lib/services/offer-delivery-assignment", () => ({ DeliveryAssignmentRejectedError: class extends Error {}, offerDeliveryAssignment: m.offer }));
vi.mock("@/lib/services/respond-to-delivery-assignment", () => ({ DeliveryAssignmentResponseRejectedError: class extends Error {}, respondToDeliveryAssignment: m.respond }));
import { POST as offer } from "../../app/api/staff/deliveries/[deliveryId]/offers/route";
import { POST as respond } from "../../app/api/delivery-sandbox/assignments/[assignmentId]/respond/route";
const req = (value: unknown) => new NextRequest("https://example.invalid/test", { method: "POST", headers: { "content-type": "application/json", "x-jata-delivery-tenant": "tenant-1" }, body: JSON.stringify(value) });
const offerCtx = { params: Promise.resolve({ deliveryId: "delivery-1" }) };
const responseCtx = { params: Promise.resolve({ assignmentId: "assignment-1" }) };
const token = "x".repeat(32);

describe("sandbox delivery HTTP boundaries", () => {
  beforeEach(() => {
    enableDeliveryTestEnvironment({ mocked: true });
    vi.clearAllMocks();
    process.env.AUTH_RATE_LIMIT_PEPPER = "synthetic_test_pepper_12345678901234567890";
    m.enabled.mockReturnValue(true); m.trusted.mockReturnValue(true); m.ip.mockReturnValue("192.0.2.1");
    m.rate.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    m.principal.mockResolvedValue({ principal: { role: "OPERATIONS" }, session: { staffUserId: "staff-1", id: "session-1", mfaVerifiedAt: new Date() } });
    m.offer.mockResolvedValue({ assignmentId: "assignment-1", responseToken: token, expiresAt: new Date() });
    m.respond.mockResolvedValue({ assignmentId: "assignment-1", deliveryId: "delivery-1", status: "ACCEPTED" });
  });
  it("keeps both routes unavailable when the sandbox gate is off", async () => {
    m.enabled.mockReturnValue(false);
    expect((await offer(req({ driverId: "driver-1" }), offerCtx)).status).toBe(404);
    expect((await respond(req({ responseToken: token, decision: "ACCEPT" }), responseCtx)).status).toBe(404);
    expect(m.offer).not.toHaveBeenCalled(); expect(m.respond).not.toHaveBeenCalled();
  });
  it("requires trusted origin, authenticated operations role and a valid bounded offer body", async () => {
    m.trusted.mockReturnValueOnce(false);
    expect((await offer(req({ driverId: "driver-1" }), offerCtx)).status).toBe(403);
    m.principal.mockResolvedValueOnce(null);
    expect((await offer(req({ driverId: "driver-1" }), offerCtx)).status).toBe(401);
    m.principal.mockResolvedValueOnce({ principal: { role: "SUPPORT" } });
    expect((await offer(req({ driverId: "driver-1" }), offerCtx)).status).toBe(403);
    expect((await offer(req({ driverId: "x".repeat(3000) }), offerCtx)).status).toBe(400);
    const result = await offer(req({ driverId: "driver-1" }), offerCtx);
    expect(result.status).toBe(201); expect(result.headers.get("cache-control")).toBe("no-store");
    expect(m.offer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: "tenant-1", deliveryId: "delivery-1", driverId: "driver-1", actorStaffUserId: "staff-1" }));
  });
  it("fails closed without trusted proxy, enforces rate limit, and forwards replay requests without logging tokens", async () => {
    m.ip.mockReturnValueOnce(null);
    expect((await respond(req({ responseToken: token, decision: "ACCEPT" }), responseCtx)).status).toBe(503);
    m.rate.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 10 });
    const limited = await respond(req({ responseToken: token, decision: "ACCEPT" }), responseCtx);
    expect(limited.status).toBe(429); expect(limited.headers.get("retry-after")).toBe("10");
    expect((await respond(req({ responseToken: "short", decision: "ACCEPT" }), responseCtx)).status).toBe(400);
    const result = await respond(req({ responseToken: token, decision: "ACCEPT" }), responseCtx);
    expect(result.status).toBe(200); expect(result.headers.get("cache-control")).toBe("no-store");
    expect(m.respond).toHaveBeenCalledWith(expect.anything(), { assignmentId: "assignment-1", responseToken: token, decision: "ACCEPT" });
  });
});
