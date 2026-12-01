import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isVerifiedWhatsAppOwner, lockWhatsAppOwnerRows, type WhatsAppOwnerSession } from "./whatsapp-owner-authorization";

export class WhatsAppHandoffAccessError extends Error {
  constructor() { super("WhatsApp handoff unavailable"); this.name = "WhatsAppHandoffAccessError"; }
}

async function authorize(tx: Prisma.TransactionClient, principal: WhatsAppOwnerSession, clock: () => Date) {
  if (!await isVerifiedWhatsAppOwner(tx, principal, clock())) throw new WhatsAppHandoffAccessError();
}

/** Owner-only inbox. Message bodies are returned only to the verified owner, never logged. */
export async function listWhatsAppHandoffs(db: PrismaClient, principal: WhatsAppOwnerSession, clock: () => Date = () => new Date()) {
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, principal);
    await authorize(tx, principal, clock);
    const handoffs = await tx.whatsAppConversation.findMany({
      where: { state: "HUMAN_HANDOFF" }, orderBy: { updatedAt: "desc" }, take: 25,
      select: { id: true, senderE164: true, buyerId: true, handoffReason: true, lastInboundAt: true, updatedAt: true },
    });
    await authorize(tx, principal, clock);
    await tx.auditEvent.create({ data: { actorId: principal.actorStaffUserId, action: "WHATSAPP_HANDOFF_INDEX_VIEWED",
      entityType: "WhatsAppChannel", entityId: "jata-foods-approved-channel", metadata: { returnedCount: handoffs.length } } });
    await authorize(tx, principal, clock);
    return handoffs;
  }, { maxWait: 5000, timeout: 15_000 });
}

/** Bounded detail for one handoff; no order, consent, or sender identity is inferred. */
export async function getWhatsAppHandoff(db: PrismaClient, principal: WhatsAppOwnerSession, conversationId: string, clock: () => Date = () => new Date()) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) throw new WhatsAppHandoffAccessError();
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, principal);
    await authorize(tx, principal, clock);
    const conversation = await tx.whatsAppConversation.findFirst({
      where: { id: conversationId, state: "HUMAN_HANDOFF" },
      select: { id: true, senderE164: true, buyerId: true, handoffReason: true, lastInboundAt: true },
    });
    if (!conversation) throw new WhatsAppHandoffAccessError();
    const messages = await tx.whatsAppInboundMessage.findMany({
      where: { fromE164: conversation.senderE164 }, orderBy: { receivedAt: "desc" }, take: 20,
      select: { providerMessageId: true, kind: true, text: true, interactiveId: true, providerTimestamp: true, processError: true },
    });
    await authorize(tx, principal, clock);
    await tx.auditEvent.create({ data: { actorId: principal.actorStaffUserId, action: "WHATSAPP_HANDOFF_DETAIL_VIEWED",
      entityType: "WhatsAppConversation", entityId: conversationId, metadata: { returnedCount: messages.length } } });
    await authorize(tx, principal, clock);
    return { conversation, messages };
  }, { maxWait: 5000, timeout: 15_000 });
}

/**
 * Close a reviewed handoff. This never enables automation or sends a message.
 * The sender lock serializes closure with inbound processing and STOP ingest.
 */
export async function closeWhatsAppHandoff(db: PrismaClient, principal: WhatsAppOwnerSession, conversationId: string, clock: () => Date = () => new Date()) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) throw new WhatsAppHandoffAccessError();
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, principal);
    await authorize(tx, principal, clock);
    const conversation = await tx.whatsAppConversation.findUnique({ where: { id: conversationId }, select: { id: true, senderE164: true } });
    if (!conversation) throw new WhatsAppHandoffAccessError();
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${conversation.senderE164}, 0)) IS NULL`);
    // A session or MFA challenge can expire while the sender lock is held.
    await authorize(tx, principal, clock);
    const changed = await tx.whatsAppConversation.updateMany({
      where: { id: conversationId, senderE164: conversation.senderE164, state: "HUMAN_HANDOFF" },
      data: { state: "CLOSED", handoffReason: null, lastResponse: null },
    });
    if (changed.count !== 1) throw new WhatsAppHandoffAccessError();
    await tx.auditEvent.create({ data: {
      actorId: principal.actorStaffUserId, action: "WHATSAPP_HANDOFF_CLOSED", entityType: "WhatsAppConversation",
      entityId: conversationId, metadata: { transition: "HUMAN_HANDOFF_TO_CLOSED" },
    } });
    await authorize(tx, principal, clock);
    return { conversationId, state: "CLOSED" as const };
  }, { maxWait: 5000, timeout: 15_000 });
}
