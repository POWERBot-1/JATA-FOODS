import { Prisma, PrismaClient } from "@/generated/prisma/client";

export class WhatsAppHandoffAuthorizationError extends Error {
  constructor(message = "Staff account is not authorized to resolve WhatsApp handoff") {
    super(message);
    this.name = "WhatsAppHandoffAuthorizationError";
  }
}

/** Staff-only resume action. Staff must be active and have verified MFA. */
export async function resolveWhatsAppHandoff(
  db: PrismaClient,
  input: { senderE164: string; actorStaffUserId: string; now?: Date },
): Promise<{ conversationId: string; state: "AUTOMATED" }> {
  const now = input.now ?? new Date();
  if (!/^\+[1-9]\d{7,14}$/.test(input.senderE164) || !input.actorStaffUserId.trim() ||
      !Number.isFinite(now.getTime())) {
    throw new WhatsAppHandoffAuthorizationError("Valid sender, staff actor and timestamp are required");
  }

  return db.$transaction(async (tx) => {
    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: {
        id: true,
        status: true,
        role: true,
        mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
      },
    });
    if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
        !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        !["OWNER", "OPERATIONS", "SUPPORT"].includes(actor.role)) {
      throw new WhatsAppHandoffAuthorizationError();
    }

    const conversation = await tx.whatsAppConversation.findUnique({
      where: { senderE164: input.senderE164 },
      select: { id: true, state: true, buyerId: true, handoffReason: true },
    });
    if (!conversation || conversation.state !== "HUMAN_HANDOFF") {
      throw new WhatsAppHandoffAuthorizationError("Conversation is not awaiting staff handoff");
    }

    const updated = await tx.whatsAppConversation.updateMany({
      where: { id: conversation.id, state: "HUMAN_HANDOFF" },
      data: { state: "AUTOMATED", handoffReason: null },
    });
    if (updated.count !== 1) {
      throw new WhatsAppHandoffAuthorizationError("Conversation state changed; reload before retrying");
    }

    await tx.auditEvent.create({
      data: {
        actorId: actor.id,
        action: "WHATSAPP_HANDOFF_RESOLVED",
        entityType: "WhatsAppConversation",
        entityId: conversation.id,
        metadata: {
          buyerId: conversation.buyerId,
          previousReason: conversation.handoffReason,
        },
        createdAt: now,
      },
    });
    return { conversationId: conversation.id, state: "AUTOMATED" as const };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
