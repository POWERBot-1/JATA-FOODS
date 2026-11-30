import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ origin: vi.fn(), principal: vi.fn(), send: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.origin, getVerifiedStaffPrincipal: mocks.principal }));
vi.mock("@/lib/services/send-consented-whatsapp-template", () => ({ sendConsentedWhatsAppTemplate: mocks.send }));
import { POST } from "../../app/api/staff/whatsapp/templates/send/route";

const body = { buyerId: "buyer-1", to: "+15550100123", templateName: "approved_template", languageCode: "en" };
function request(data: unknown = body, headers: Record<string, string> = {}) {
  return new NextRequest("https://example.invalid/api/staff/whatsapp/templates/send", {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": "synthetic-intent-key-0001", ...headers }, body: JSON.stringify(data),
  });
}
function owner() {
  return { principal: { role: "OWNER" }, session: { id: "session-1", staffUserId: "owner-1", mfaVerifiedAt: new Date() } };
}

beforeEach(() => { vi.clearAllMocks(); mocks.origin.mockReturnValue(true); mocks.principal.mockResolvedValue(owner()); });

describe("owner WhatsApp send HTTP endpoint", () => {
  it("rejects untrusted origins, unauthenticated and non-owner sessions without calling the service", async () => {
    mocks.origin.mockReturnValueOnce(false);
    expect((await POST(request())).status).toBe(403);
    mocks.principal.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    const nonOwner = owner(); nonOwner.principal.role = "OPERATIONS";
    mocks.principal.mockResolvedValueOnce(nonOwner);
    expect((await POST(request())).status).toBe(403);
    const stale = owner(); stale.session.mfaVerifiedAt = new Date(Date.now() - 600_000);
    mocks.principal.mockResolvedValueOnce(stale);
    expect((await POST(request())).status).toBe(403);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("returns a generic no-store error when session resolution fails", async () => {
    mocks.principal.mockRejectedValueOnce(new Error("synthetic sensitive database error"));
    const response = await POST(request());
    expect(response.status).toBe(503); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("synthetic sensitive database error");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects request-supplied actor claims rather than trusting them", async () => {
    expect((await POST(request({ ...body, actorStaffUserId: "someone-else" }))).status).toBe(400);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("passes only the authenticated session and caller's idempotency key into the service", async () => {
    mocks.send.mockResolvedValue({ state: "SENT", providerMessageId: "wamid.synthetic", auditEventId: "audit-1", replayed: false });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      ...body, idempotencyKey: "synthetic-intent-key-0001", actorStaffUserId: "owner-1", staffSessionId: "session-1",
    }));
  });

  it("exposes bounded retry-after on a rate-limit rejection without initiating a retry", async () => {
    mocks.send.mockResolvedValue({ state: "FAILED", kind: "RETRYABLE", graphCode: 130429, retryAfterSeconds: 30, auditEventId: "audit-1", replayed: false });
    const response = await POST(request());
    expect(response.status).toBe(429); expect(response.headers.get("retry-after")).toBe("30");
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("returns a non-success response for unknown outcomes and never echoes an exception", async () => {
    mocks.send.mockResolvedValueOnce({ state: "FAILED", kind: "UNKNOWN", graphCode: null, retryAfterSeconds: null, auditEventId: "audit-1", replayed: false });
    expect((await POST(request())).status).toBe(202);
    mocks.send.mockRejectedValueOnce(new Error("sensitive synthetic provider detail"));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("sensitive synthetic provider detail");
  });
});
