import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ sweep: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/expire-delivery-assignments", () => ({ sweepExpiredDeliveryAssignments: mocks.sweep }));
import { POST } from "../../app/api/internal/delivery-expiry/route";
const token = "synthetic_token_12345678901234567890";
const request = (authorization = `Bearer ${token}`, limit = "20") => new NextRequest(`https://example.invalid/api/internal/delivery-expiry?limit=${limit}`, { method: "POST", headers: { authorization } });

describe("delivery expiry worker boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "false";
    process.env.DELIVERY_EXPIRY_WORKER_TOKEN = token;
    mocks.sweep.mockResolvedValue({ scanned: 0, expired: 0, pruned: 0 });
  });
  afterEach(() => { delete process.env.DELIVERY_EXPIRY_WORKER_ENABLED; delete process.env.DELIVERY_EXPIRY_WORKER_TOKEN; });
  it("fails closed while disabled or with an invalid token", async () => {
    expect((await POST(request())).status).toBe(404);
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    expect((await POST(request(`Bearer ${"x".repeat(token.length)}`))).status).toBe(404);
    expect(mocks.sweep).not.toHaveBeenCalled();
  });
  it("enforces a bounded batch and invokes the sweep when authorized", async () => {
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    expect((await POST(request(undefined, "51"))).status).toBe(400);
    expect((await POST(request())).status).toBe(200);
    expect(mocks.sweep).toHaveBeenCalledWith(expect.anything(), { limit: 20 });
  });
});
