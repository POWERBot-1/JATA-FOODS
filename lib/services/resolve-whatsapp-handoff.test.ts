import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { resolveWhatsAppHandoff, WhatsAppHandoffAuthorizationError } from "./resolve-whatsapp-handoff";

function dbFor(actor: unknown, conversation: unknown) {
  const tx = {
    staffUser: { findUnique: vi.fn().mockResolvedValue(actor) },
    whatsAppConversation: {
      findUnique: vi.fn().mockResolvedValue(conversation),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    auditEvent: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
  };
  return {
    db: { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)) } as unknown as PrismaClient,
    tx,
  };
}

const actor = {
  id: "staff-1",
  status: "ACTIVE",
  role: "OPERATIONS",
  mfaEnforced: true,
  mfaCredential: { verifiedAt: new Date(), enabledAt: new Date() },
};
const conversation = {
  id: "conversation-1",
  state: "HUMAN_HANDOFF",
  buyerId: "buyer-1",
  handoffReason: "BUYER_REQUESTED_HUMAN_SUPPORT",
};

describe("resolve WhatsApp human handoff", () => {
  it("requires active staff with enforced and verified MFA", async () => {
    const { db } = dbFor({ ...actor, mfaCredential: null }, conversation);
    await expect(resolveWhatsAppHandoff(db, {
      senderE164: "+254700000001", actorStaffUserId: "staff-1",
    })).rejects.toBeInstanceOf(WhatsAppHandoffAuthorizationError);
  });

  it("resumes a handoff and writes an audit event", async () => {
    const { db, tx } = dbFor(actor, conversation);
    await expect(resolveWhatsAppHandoff(db, {
      senderE164: "+254700000001", actorStaffUserId: "staff-1",
    })).resolves.toEqual({ conversationId: "conversation-1", state: "AUTOMATED" });
    expect(tx.whatsAppConversation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "conversation-1", state: "HUMAN_HANDOFF" },
      data: { state: "AUTOMATED", handoffReason: null },
    }));
    expect(tx.auditEvent.create).toHaveBeenCalled();
  });

  it("does not resume a conversation that is not awaiting handoff", async () => {
    const { db } = dbFor(actor, { ...conversation, state: "AUTOMATED" });
    await expect(resolveWhatsAppHandoff(db, {
      senderE164: "+254700000001", actorStaffUserId: "staff-1",
    })).rejects.toBeInstanceOf(WhatsAppHandoffAuthorizationError);
  });
});
