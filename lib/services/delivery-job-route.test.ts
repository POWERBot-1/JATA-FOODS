import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ trusted: vi.fn(), principal: vi.fn(), create: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.trusted, getVerifiedStaffPrincipal: mocks.principal }));
vi.mock("@/lib/services/create-delivery-job", () => ({ DeliveryJobRejectedError: class extends Error {}, createDeliveryJob: mocks.create }));
import { POST } from "../../app/api/staff/deliveries/jobs/route";

const request = (tenant?: string) => new NextRequest("https://example.invalid/test", { method: "POST", headers: {
  "content-type": "application/json", ...(tenant ? { "x-jata-delivery-tenant": tenant } : {}),
}, body: JSON.stringify({ orderId: "order-1" }) });

describe("delivery job route tenant selector", () => {
  beforeEach(() => {
    enableDeliveryTestEnvironment({ mocked: true });
    vi.clearAllMocks(); mocks.trusted.mockReturnValue(true);
    mocks.principal.mockResolvedValue({ session: { staffUserId: "staff-1", id: "session-1", mfaVerifiedAt: new Date() } });
    mocks.create.mockResolvedValue({ deliveryId: "delivery-1", replayed: false });
  });
  it("fails closed without a tenant and forwards the selector for transactional authorization", async () => {
    expect((await POST(request())).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
    const result = await POST(request("tenant-1"));
    expect(result.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: "tenant-1", orderId: "order-1", actorStaffUserId: "staff-1" }));
  });
});
