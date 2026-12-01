import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ principal: vi.fn(), origin: vi.fn(), list: vi.fn(), detail: vi.fn(), acknowledge: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ getVerifiedStaffPrincipal: mocks.principal, hasTrustedRequestOrigin: mocks.origin }));
vi.mock("@/lib/services/whatsapp-unhandled-owner", () => ({ listUnhandledWhatsAppReceipts: mocks.list, getUnhandledWhatsAppReceipt: mocks.detail, acknowledgeUnhandledWhatsAppReceipt: mocks.acknowledge }));
import { GET, POST } from "../../app/api/staff/whatsapp/unhandled-webhooks/route";
const req = (query = "") => new NextRequest(`https://example.invalid/api/staff/whatsapp/unhandled-webhooks${query}`);
const owner = () => ({ principal: { role: "OWNER" }, session: { id: "session-1", staffUserId: "owner-1", mfaVerifiedAt: new Date() } });
beforeEach(() => { vi.clearAllMocks(); mocks.principal.mockResolvedValue(owner()); mocks.origin.mockReturnValue(true); });

describe("unhandled WhatsApp review endpoint", () => {
  it("requires the owner and recent MFA", async () => {
    mocks.principal.mockResolvedValueOnce(null);
    expect((await GET(req())).status).toBe(403);
    const stale = owner(); stale.session.mfaVerifiedAt = new Date(Date.now() - 600_000); mocks.principal.mockResolvedValueOnce(stale);
    expect((await GET(req())).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it("requires explicit owner attestation and a trusted origin before acknowledging", async () => {
    const post = (body: unknown) => new NextRequest("https://example.invalid/api/staff/whatsapp/unhandled-webhooks", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const body = { hash: "a".repeat(64), confirmedConsentAndIdentityReviewed: true };
    mocks.origin.mockReturnValueOnce(false);
    expect((await POST(post(body))).status).toBe(403);
    expect((await POST(post({ ...body, confirmedConsentAndIdentityReviewed: false }))).status).toBe(400);
    expect(mocks.acknowledge).not.toHaveBeenCalled();
    mocks.acknowledge.mockResolvedValue({ reviewed: true });
    expect((await POST(post(body))).status).toBe(200);
    expect(mocks.acknowledge).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actorStaffUserId: "owner-1" }), body.hash, true, [], false);
    expect((await POST(post({ ...body, revokeAddresses: [42] }))).status).toBe(400);
    expect((await POST(post({ ...body, confirmedRedactedFragmentsReviewed: "true" }))).status).toBe(400);
    expect((await POST(post({ ...body, revokeAddresses: ["+12025550123"], confirmedRedactedFragmentsReviewed: true }))).status).toBe(200);
    expect(mocks.acknowledge).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), body.hash, true, ["+12025550123"], true);
  });
  it("returns a no-store list or detail and never echoes error text", async () => {
    mocks.list.mockResolvedValue([]); mocks.detail.mockResolvedValueOnce({ payload: { synthetic: true } });
    const list = await GET(req()); expect(list.status).toBe(200); expect(list.headers.get("cache-control")).toBe("no-store");
    expect((await GET(req(`?hash=${"a".repeat(64)}`))).status).toBe(200);
    mocks.detail.mockRejectedValueOnce(new Error("synthetic sensitive message"));
    const failed = await GET(req(`?hash=${"a".repeat(64)}`));
    expect(failed.status).toBe(404); expect(await failed.text()).not.toContain("synthetic sensitive message");
  });
});
