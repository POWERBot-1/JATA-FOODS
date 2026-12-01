import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ origin: vi.fn(), principal: vi.fn(), list: vi.fn(), detail: vi.fn(), close: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.origin, getVerifiedStaffPrincipal: mocks.principal }));
vi.mock("@/lib/services/whatsapp-handoff-owner", () => ({ listWhatsAppHandoffs: mocks.list, getWhatsAppHandoff: mocks.detail, closeWhatsAppHandoff: mocks.close }));
import { GET, POST } from "../../app/api/staff/whatsapp/handoffs/route";

function owner() { return { principal: { role: "OWNER" }, session: { id: "session-1", staffUserId: "owner-1", mfaVerifiedAt: new Date() } }; }
const get = (query = "") => new NextRequest(`https://example.invalid/api/staff/whatsapp/handoffs${query}`);
const post = (body: unknown = { conversationId: "conv-1" }) => new NextRequest("https://example.invalid/api/staff/whatsapp/handoffs", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
beforeEach(() => { vi.clearAllMocks(); mocks.origin.mockReturnValue(true); mocks.principal.mockResolvedValue(owner()); });

describe("owner handoff HTTP routes", () => {
  it("does not return handoffs for an unauthenticated or non-owner session", async () => {
    mocks.principal.mockResolvedValueOnce(null);
    expect((await GET(get())).status).toBe(403);
    const other = owner(); other.principal.role = "SUPPORT"; mocks.principal.mockResolvedValueOnce(other);
    expect((await GET(get())).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("returns no-store owner-only list and detail", async () => {
    mocks.list.mockResolvedValue([]); mocks.detail.mockResolvedValue({ conversation: {}, messages: [] });
    const list = await GET(get()); expect(list.status).toBe(200); expect(list.headers.get("cache-control")).toBe("no-store");
    expect((await GET(get("?conversationId=conv-1"))).status).toBe(200);
    expect(mocks.detail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actorStaffUserId: "owner-1" }), "conv-1");
  });

  it("requires a trusted origin and rejects forged actor fields before closing", async () => {
    mocks.origin.mockReturnValueOnce(false);
    expect((await POST(post())).status).toBe(403);
    expect((await POST(post({ conversationId: "conv-1", actorStaffUserId: "forged" }))).status).toBe(400);
    expect(mocks.close).not.toHaveBeenCalled();
    mocks.close.mockResolvedValue({ conversationId: "conv-1", state: "CLOSED" });
    expect((await POST(post())).status).toBe(200);
    expect(mocks.close).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ staffSessionId: "session-1" }), "conv-1");
  });
});
