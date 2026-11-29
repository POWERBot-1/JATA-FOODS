import { Prisma, PrismaClient } from "@/generated/prisma/client";

export class QuotePublicationRejectedError extends Error {
  constructor(message = "Quote cannot be published by this staff account") {
    super(message);
    this.name = "QuotePublicationRejectedError";
  }
}

/**
 * Makes a saved quote visible for buyer acceptance. This is an internal
 * approval action only; it does not send WhatsApp/SMS/email or create a PO.
 */
export async function publishBuyerQuote(
  db: PrismaClient,
  input: { quoteId: string; actorStaffUserId: string; now?: Date },
): Promise<{ quoteId: string; status: "SENT"; validUntil: Date }> {
  const now = input.now ?? new Date();
  if (!input.quoteId.trim() || !input.actorStaffUserId.trim() || !Number.isFinite(now.getTime())) {
    throw new QuotePublicationRejectedError("Valid quote, staff actor and timestamp are required");
  }

  return db.$transaction(async (tx) => {
    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true, mfaCredential: { select: { verifiedAt: true, enabledAt: true } } },
    });
    if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
        !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        !["OWNER", "OPERATIONS", "PROCUREMENT"].includes(actor.role)) {
      throw new QuotePublicationRejectedError();
    }

    const quote = await tx.quote.findUnique({
      where: { id: input.quoteId },
      select: { id: true, buyerId: true, status: true, validUntil: true, lines: { select: { id: true } } },
    });
    if (!quote || quote.status !== "DRAFT" || !quote.validUntil ||
        quote.validUntil <= now || quote.lines.length === 0) {
      throw new QuotePublicationRejectedError("Only a non-empty, unexpired draft quote can be published");
    }

    const updated = await tx.quote.updateMany({
      where: { id: quote.id, status: "DRAFT", validUntil: { gt: now } },
      data: { status: "SENT" },
    });
    if (updated.count !== 1) throw new QuotePublicationRejectedError("Quote state changed; reload before retrying");

    await tx.whatsAppConversation.updateMany({
      where: {
        buyerId: quote.buyerId,
        state: "HUMAN_HANDOFF",
        handoffReason: `QUOTE_REQUIRES_STAFF_PUBLICATION:${quote.id}`,
      },
      data: { state: "AUTOMATED", handoffReason: null },
    });

    await tx.auditEvent.create({
      data: {
        actorId: actor.id,
        action: "BUYER_QUOTE_PUBLISHED",
        entityType: "Quote",
        entityId: quote.id,
        metadata: { buyerId: quote.buyerId, lineCount: quote.lines.length },
        createdAt: now,
      },
    });
    return { quoteId: quote.id, status: "SENT" as const, validUntil: quote.validUntil };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
