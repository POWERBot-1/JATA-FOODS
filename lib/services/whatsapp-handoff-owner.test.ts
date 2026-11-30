import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { closeWhatsAppHandoff, getWhatsAppHandoff, listWhatsAppHandoffs } from "./whatsapp-handoff-owner";

function setup(role = "OWNER") {
  const now = new Date();
  const principal = { actorStaffUserId: "owner-1", staffSessionId: "session-1", mfaVerifiedAt: now };
  const session = vi.fn().mockResolvedValue({ staffUserId: "owner-1", mfaVerifiedAt: now, expiresAt: new Date(now.getTime() + 60000), revokedAt: null });
  const actor = vi.fn().mockResolvedValue({ status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: now, enabledAt: now } });
  const findMany = vi.fn().mockResolvedValue([]);
  const conversation = { id: "conv-1", senderE164: "+15550100123" };
  const findFirst = vi.fn().mockResolvedValue(conversation);
  const findUnique = vi.fn().mockResolvedValue(conversation);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const audit = vi.fn().mockResolvedValue({});
  const queryRaw = vi.fn().mockResolvedValue([]);
  const tx = { staffSession: { findUnique: session }, staffUser: { findUnique: actor }, $queryRaw: queryRaw,
    whatsAppConversation: { findMany, findFirst, findUnique, updateMany },
    whatsAppInboundMessage: { findMany: vi.fn().mockResolvedValue([{ kind: "text", text: "synthetic content" }]) },
    auditEvent: { create: audit },
  };
  const db = { ...tx, $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(tx)) } as unknown as PrismaClient;
  return { db, principal, session, actor, findMany, findFirst, findUnique, updateMany, audit, queryRaw };
}

describe("owner-only WhatsApp human handoff", () => {
  it("denies another role before returning any conversation data", async () => {
    const { db, principal, findMany } = setup("OPERATIONS");
    await expect(listWhatsAppHandoffs(db, principal)).rejects.toThrow("WhatsApp handoff unavailable");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns a bounded list and bounded detail only to the verified owner", async () => {
    const { db, principal, findMany } = setup();
    await listWhatsAppHandoffs(db, principal);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 25, where: { state: "HUMAN_HANDOFF" } }));
    const detail = await getWhatsAppHandoff(db, principal, "conv-1");
    expect(detail.messages).toHaveLength(1);
    expect(db.whatsAppInboundMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20 }));
  });

  it("closes under the sender lock and appends an audit without personal data", async () => {
    const { db, principal, updateMany, audit, queryRaw } = setup();
    expect(await closeWhatsAppHandoff(db, principal, "conv-1")).toEqual({ conversationId: "conv-1", state: "CLOSED" });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: "CLOSED", lastResponse: null }) }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain("+15550100123");
    expect(JSON.stringify(audit.mock.calls)).not.toContain("synthetic content");
  });

  it("refuses to close a stale handoff and does not create an audit event", async () => {
    const { db, principal, updateMany, audit } = setup(); updateMany.mockResolvedValue({ count: 0 });
    await expect(closeWhatsAppHandoff(db, principal, "conv-1")).rejects.toThrow("WhatsApp handoff unavailable");
    expect(audit).not.toHaveBeenCalled();
  });
});
