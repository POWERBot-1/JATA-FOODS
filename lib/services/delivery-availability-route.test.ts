import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ trusted: vi.fn(), principal: vi.fn(), confirm: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.trusted, getVerifiedStaffPrincipal: mocks.principal }));
vi.mock("@/lib/services/confirm-delivery-availability", () => ({ DeliveryAvailabilityRejectedError: class extends Error {}, confirmDeliveryAvailability: mocks.confirm }));
import { POST } from "../../app/api/staff/delivery-drivers/[driverId]/availability/route";
const ctx = { params: Promise.resolve({ driverId: "driver-1" }) };
const request = (body: unknown) => new NextRequest("https://example.invalid/api/staff/delivery-drivers/driver-1/availability", { method: "POST", headers: { "content-type": "application/json", "x-jata-delivery-tenant": "tenant-1" }, body: JSON.stringify(body) });
const input = { driverConfirmed: true, idempotencyKey: "synthetic_key_12345" };

describe("delivery availability HTTP boundary", () => {
  beforeEach(() => {
    enableDeliveryTestEnvironment({ mocked: true });
    vi.clearAllMocks();
    mocks.trusted.mockReturnValue(true);
    mocks.principal.mockResolvedValue({ principal: { role: "OPERATIONS" }, session: { staffUserId: "staff-1", id: "session-1", mfaVerifiedAt: new Date("2026-11-28T12:00:00Z") } });
    mocks.confirm.mockResolvedValue({ driverId: "driver-1", status: "AVAILABLE", confirmedAt: "2026-11-28T12:00:00.000Z", replayed: true });
  });
  it("rejects untrusted origin, missing session and unrelated role", async () => {
    mocks.trusted.mockReturnValueOnce(false);
    expect((await POST(request(input), ctx)).status).toBe(403);
    mocks.principal.mockResolvedValueOnce(null);
    expect((await POST(request(input), ctx)).status).toBe(401);
    mocks.principal.mockResolvedValueOnce({ principal: { role: "SUPPORT" } });
    expect((await POST(request(input), ctx)).status).toBe(403);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
  it("requires explicit attestation and forwards an idempotency key", async () => {
    expect((await POST(request({ ...input, driverConfirmed: false }), ctx)).status).toBe(400);
    const response = await POST(request(input), ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ replayed: true });
    expect(mocks.confirm).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: "tenant-1", driverId: "driver-1", actorStaffUserId: "staff-1", ...input }));
  });
});
