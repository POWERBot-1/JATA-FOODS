import { afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ claim: vi.fn(), complete: vi.fn(), fail: vi.fn(), dispatch: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { auditEvent: { create: mocks.audit } } }));
vi.mock("@/lib/services/outbox-lease", () => ({ claimOutboxEvents: mocks.claim, completeOutboxEvent: mocks.complete, failOutboxEvent: mocks.fail }));
vi.mock("@/lib/services/dispatch-outbox-event", () => ({ dispatchOutboxEvent: mocks.dispatch }));
import { POST } from "../../app/api/internal/whatsapp-worker/route";
const token = "synthetic_whatsapp_worker_token_1234567890";
const req = (auth: string) => new NextRequest("https://example.invalid/api/internal/whatsapp-worker", { method: "POST", headers: { authorization: `Bearer ${auth}` } });
afterEach(() => { delete process.env.WHATSAPP_WORKER_ENABLED; delete process.env.WHATSAPP_WORKER_TOKEN; vi.clearAllMocks(); });
it("denies disabled, wrong and placeholder credentials before any claims", async () => {
  process.env.WHATSAPP_WORKER_TOKEN = token;
  expect((await POST(req(token))).status).toBe(404);
  process.env.WHATSAPP_WORKER_ENABLED = "true";
  expect((await POST(req("wrong_token_123456789012345678901234"))).status).toBe(404);
  process.env.WHATSAPP_WORKER_TOKEN = "REPLACE_WITH_DIFFERENT_RANDOM_SECRET_MIN_32_BYTES";
  expect((await POST(req(process.env.WHATSAPP_WORKER_TOKEN))).status).toBe(404);
  expect(mocks.claim).not.toHaveBeenCalled();
});
it("binds claim and completion to the fixed webhook purpose", async () => {
  process.env.WHATSAPP_WORKER_ENABLED = "true"; process.env.WHATSAPP_WORKER_TOKEN = token;
  const scope = { aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received" };
  const event = { id: "event-1", leaseToken: "lease-1", ...scope };
  mocks.claim.mockResolvedValue([event]); mocks.complete.mockResolvedValue(true);
  expect((await POST(req(token))).status).toBe(200);
  expect(mocks.claim).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scope }));
  expect(mocks.complete).toHaveBeenCalledWith(expect.anything(), { id: event.id, leaseToken: event.leaseToken, scope });
});
it("returns a generic error if recording a worker failure also fails", async () => {
  process.env.WHATSAPP_WORKER_ENABLED = "true"; process.env.WHATSAPP_WORKER_TOKEN = token;
  const scope = { aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received" };
  mocks.claim.mockResolvedValue([{ id: "event-1", leaseToken: "lease-1", ...scope }]);
  mocks.dispatch.mockRejectedValueOnce(new Error("synthetic private message"));
  mocks.fail.mockRejectedValueOnce(new Error("synthetic private database error"));
  const response = await POST(req(token));
  expect(response.status).toBe(503); expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).not.toContain("synthetic private");
});

it("binds failure handling to the same fixed purpose", async () => {
  process.env.WHATSAPP_WORKER_ENABLED = "true"; process.env.WHATSAPP_WORKER_TOKEN = token;
  const scope = { aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received" };
  mocks.claim.mockResolvedValue([{ id: "event-1", leaseToken: "lease-1", ...scope }]);
  mocks.dispatch.mockRejectedValueOnce(new Error("synthetic failure")); mocks.fail.mockResolvedValue("rescheduled");
  expect((await POST(req(token))).status).toBe(200);
  expect(mocks.fail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "event-1", leaseToken: "lease-1", scope }));
  expect(mocks.complete).not.toHaveBeenCalled();
});
