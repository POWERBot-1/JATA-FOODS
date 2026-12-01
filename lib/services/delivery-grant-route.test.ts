import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ trusted: vi.fn(), principal: vi.fn(), provision: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.trusted, getVerifiedStaffPrincipal: mocks.principal }));
vi.mock("@/lib/services/provision-delivery-grant", () => ({ DeliveryGrantRejectedError: class extends Error {}, provisionDeliveryGrant: mocks.provision }));
import { POST } from "../../app/api/staff/delivery-grants/route";
const body = { kind: "DRIVER", subjectId: "driver", action: "SET", expectedVersion: null, expiresAt: "2026-12-01T12:00:00.000Z", reasonCode: "ONBOARDING" };
const request = (data: unknown, tenant = "tenant") => new NextRequest("https://example.invalid/api/staff/delivery-grants", { method: "POST", headers: { "content-type": "application/json", ...(tenant && { "x-jata-delivery-tenant": tenant }) }, body: JSON.stringify(data) });
beforeEach(() => {
    enableDeliveryTestEnvironment({ mocked: true }); vi.clearAllMocks(); mocks.trusted.mockReturnValue(true); mocks.principal.mockResolvedValue({ session: { staffUserId: "owner", id: "session", mfaVerifiedAt: new Date() } }); mocks.provision.mockResolvedValue({ version: 1, active: true }); });
it("requires origin, authentication, tenant and a strict payload before provisioner authorization", async () => {
  mocks.trusted.mockReturnValueOnce(false); expect((await POST(request(body))).status).toBe(403);
  mocks.principal.mockResolvedValueOnce(null); expect((await POST(request(body))).status).toBe(401);
  expect((await POST(request(body, ""))).status).toBe(400);
  expect((await POST(request({ ...body, canProvisionDelivery: true }))).status).toBe(400);
  expect((await POST(request({ ...body, expiresAt: "not-a-date" }))).status).toBe(400);
  expect(mocks.provision).not.toHaveBeenCalled();
  expect((await POST(request(body))).status).toBe(200);
  expect(mocks.provision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: "tenant", actorStaffUserId: "owner", subjectId: "driver" }));
});
