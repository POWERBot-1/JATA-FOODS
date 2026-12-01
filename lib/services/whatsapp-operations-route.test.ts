import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ origin: vi.fn(), principal: vi.fn(), snapshot: vi.fn(), getControl: vi.fn(), setControl: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/staff-http-auth", () => ({ hasTrustedRequestOrigin: mocks.origin, getVerifiedStaffPrincipal: mocks.principal }));
vi.mock("@/lib/services/whatsapp-operations", () => ({ getWhatsAppOperationsSample: mocks.snapshot }));
vi.mock("@/lib/services/whatsapp-outbound-control", () => ({ getWhatsAppOutboundControl: mocks.getControl, setWhatsAppOutboundControl: mocks.setControl }));
import { GET as snapshot } from "../../app/api/staff/whatsapp/operations/route";
import { GET as getControl, POST as postControl } from "../../app/api/staff/whatsapp/outbound-control/route";

const owner = () => ({ principal: { role: "OWNER" }, session: { id: "session", staffUserId: "owner", mfaVerifiedAt: new Date() } });
const get = () => new NextRequest("https://example.invalid/api/staff/whatsapp/operations");
const post = (body: unknown) => new NextRequest("https://example.invalid/api/staff/whatsapp/outbound-control", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
beforeEach(() => { vi.clearAllMocks(); mocks.origin.mockReturnValue(true); mocks.principal.mockResolvedValue(owner()); });

describe("owner operations HTTP boundaries", () => {
  it("denies anonymous, non-owner and stale-MFA reads", async () => {
    mocks.principal.mockResolvedValueOnce(null); expect((await snapshot(get())).status).toBe(403);
    const nonOwner = owner(); nonOwner.principal.role = "OPERATIONS"; mocks.principal.mockResolvedValueOnce(nonOwner);
    expect((await snapshot(get())).status).toBe(403);
    const stale = owner(); stale.session.mfaVerifiedAt = new Date(Date.now() - 600_000); mocks.principal.mockResolvedValueOnce(stale);
    expect((await getControl(get())).status).toBe(403);
    expect(mocks.snapshot).not.toHaveBeenCalled(); expect(mocks.getControl).not.toHaveBeenCalled();
  });
  it("uses no-store and server-resolved owner identity", async () => {
    mocks.snapshot.mockResolvedValue({ connection: "UNKNOWN" });
    const response = await snapshot(get()); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.snapshot).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actorStaffUserId: "owner", staffSessionId: "session" }));
  });
  it("requires same-origin and accepts no caller-supplied actor or tenant", async () => {
    mocks.origin.mockReturnValueOnce(false); expect((await postControl(post({ state: "PAUSED", reason: "INCIDENT" }))).status).toBe(403);
    expect((await postControl(post({ state: "PAUSED", reason: "INCIDENT", actorStaffUserId: "forged" }))).status).toBe(400);
    expect((await postControl(post({ state: "PAUSED", reason: "INCIDENT", tenant: "foreign" }))).status).toBe(400);
    expect((await postControl(post({ state: "ACTIVE", reason: "custom free text" }))).status).toBe(400);
    expect(mocks.setControl).not.toHaveBeenCalled();
    mocks.setControl.mockResolvedValue({ state: "PAUSED", changed: true });
    const response = await postControl(post({ state: "PAUSED", reason: "INCIDENT" }));
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.setControl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actorStaffUserId: "owner", staffSessionId: "session" }), { state: "PAUSED", reason: "INCIDENT" });
  });
  it("does not echo database exceptions", async () => {
    mocks.snapshot.mockRejectedValue(new Error("private internal detail"));
    const response = await snapshot(get()); expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private internal detail");
  });
});
