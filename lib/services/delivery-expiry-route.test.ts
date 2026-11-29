import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ sweep: vi.fn(), count: vi.fn(), findFirst: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { deliveryAssignment: { count: mocks.count, findFirst: mocks.findFirst } } }));
vi.mock("@/lib/services/expire-delivery-assignments", () => ({ sweepExpiredDeliveryAssignments: mocks.sweep }));
import { GET, POST } from "../../app/api/internal/delivery-expiry/route";
const token = "synthetic_token_12345678901234567890";
const monitorToken = "synthetic_monitor_12345678901234567890";
const request = (authorization = `Bearer ${token}`, limit = "20") => new NextRequest(`https://example.invalid/api/internal/delivery-expiry?limit=${limit}`, { method: "POST", headers: { authorization } });
const monitorRequest = () => request(`Bearer ${monitorToken}`);

describe("delivery expiry worker boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "false";
    process.env.DELIVERY_EXPIRY_WORKER_TOKEN = token;
    process.env.DELIVERY_EXPIRY_MONITOR_TOKEN = monitorToken;
    mocks.sweep.mockResolvedValue({ scanned: 0, expired: 0, pruned: 0 });
    mocks.count.mockResolvedValue(0);
    mocks.findFirst.mockResolvedValue(null);
    delete process.env.DELIVERY_EXPIRY_ALERT_COUNT;
    delete process.env.DELIVERY_EXPIRY_ALERT_AGE_SECONDS;
  });
  afterEach(() => { delete process.env.DELIVERY_EXPIRY_WORKER_ENABLED; delete process.env.DELIVERY_EXPIRY_WORKER_TOKEN; delete process.env.DELIVERY_EXPIRY_MONITOR_TOKEN; delete process.env.DELIVERY_EXPIRY_ALERT_COUNT; delete process.env.DELIVERY_EXPIRY_ALERT_AGE_SECONDS; });
  it("fails closed while disabled or with an invalid token", async () => {
    expect((await POST(request())).status).toBe(404);
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    expect((await POST(request(`Bearer ${"x".repeat(token.length)}`))).status).toBe(404);
    expect(mocks.sweep).not.toHaveBeenCalled();
  });
  it("rejects the example placeholder even if enabled", async () => {
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    process.env.DELIVERY_EXPIRY_WORKER_TOKEN = "REPLACE_WITH_DIFFERENT_RANDOM_SECRET_MIN_32_BYTES";
    expect((await POST(request(`Bearer ${process.env.DELIVERY_EXPIRY_WORKER_TOKEN}`))).status).toBe(404);
  });
  it("separates monitor read access from mutation and rejects a reused or missing secret", async () => {
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    expect((await GET(request())).status).toBe(404);
    expect((await POST(monitorRequest())).status).toBe(404);
    expect((await GET(monitorRequest())).status).toBe(200);
    process.env.DELIVERY_EXPIRY_MONITOR_TOKEN = token;
    expect((await GET(request())).status).toBe(404);
    expect((await POST(request())).status).toBe(404);
    delete process.env.DELIVERY_EXPIRY_MONITOR_TOKEN;
    expect((await GET(monitorRequest())).status).toBe(404);
    expect(mocks.sweep).not.toHaveBeenCalled();
  });
  it("exposes aggregate backlog only to an authorized monitor, and fails safely on database errors", async () => {
    expect((await GET(monitorRequest())).status).toBe(404);
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    mocks.count.mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    const result = await GET(monitorRequest());
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ expiredOffers: 2, expiredProofs: 3 });
    mocks.count.mockRejectedValueOnce(new Error("private details"));
    const failed = await GET(monitorRequest());
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private details");
  });
  it("signals count and age threshold breaches without exposing assignment data", async () => {
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    process.env.DELIVERY_EXPIRY_ALERT_COUNT = "3";
    mocks.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    const countAlert = await GET(monitorRequest());
    expect(countAlert.status).toBe(503);
    expect(await countAlert.json()).toMatchObject({ alert: true, expiredOffers: 2, expiredProofs: 1 });
    process.env.DELIVERY_EXPIRY_ALERT_AGE_SECONDS = "1";
    mocks.findFirst.mockResolvedValueOnce({ expiresAt: new Date(Date.now() - 3000) });
    const ageAlert = await GET(monitorRequest());
    expect(ageAlert.status).toBe(503);
    expect(await ageAlert.json()).toMatchObject({ alert: true });
    process.env.DELIVERY_EXPIRY_ALERT_COUNT = "invalid";
    expect((await GET(monitorRequest())).status).toBe(503);
  });
  it("enforces a bounded batch and invokes the sweep when authorized", async () => {
    process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
    expect((await POST(request(undefined, "51"))).status).toBe(400);
    expect((await POST(request())).status).toBe(200);
    expect(mocks.sweep).toHaveBeenCalledWith(expect.anything(), { limit: 20 });
    mocks.sweep.mockRejectedValueOnce(new Error("sensitive database details"));
    const failed = await POST(request());
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("sensitive database details");
    expect((await POST(request())).status).toBe(200);
  });
});
