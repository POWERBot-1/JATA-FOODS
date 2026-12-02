import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hasWhatsAppAddressOptOut } from "./whatsapp-consent";

async function markProcessed(db: Prisma.TransactionClient, id: string, now: Date) {
  await db.whatsAppInboundMessage.updateMany({
    where: { id, processedAt: null },
    data: { processedAt: now, processError: null },
  });
}

async function setHandoff(
  db: Prisma.TransactionClient,
  input: { senderE164: string; reason: string; inboundAt: Date; now: Date },
) {
  await db.whatsAppConversation.upsert({
    where: { senderE164: input.senderE164 },
    create: {
      senderE164: input.senderE164,
      state: "HUMAN_HANDOFF",
      basket: [],
      handoffReason: input.reason,
      lastInboundAt: input.inboundAt,
    },
    update: {
      state: "HUMAN_HANDOFF",
      handoffReason: input.reason,
      lastInboundAt: input.inboundAt,
    },
  });
}

export type WhatsAppConversationProcessResult =
  | { outcome: "processed"; response: string | null }
  | { outcome: "handoff"; reason: string }
  | { outcome: "duplicate" }
  | { outcome: "opted-out" };

type ExpectedInbound = { fromE164: string; kind: string; text: string | null; interactiveId: string | null;
  providerTimestamp: Date; requestsOptOut: boolean };
type ProcessInput = { providerMessageId: string; now?: Date; expected?: ExpectedInbound };

export class WhatsAppInboundIdentityConflictError extends Error {
  constructor() { super("WHATSAPP_INBOUND_IDENTITY_CONFLICT"); this.name = "WhatsAppInboundIdentityConflictError"; }
}

/**
 * Deterministic, inbound-only triage. It never sends messages or executes
 * buyer-scoped commands without a verified buyer authority.
 */
async function processWhatsAppInboundMessageUnlocked(
  db: Prisma.TransactionClient,
  input: ProcessInput,
): Promise<WhatsAppConversationProcessResult> {
  const now = input.now ?? new Date();
  const message = await db.whatsAppInboundMessage.findUnique({
    where: { providerMessageId: input.providerMessageId },
  });
  if (!message) throw new Error("WhatsApp inbound message was not durably ingested");
  const expected = input.expected;
  if (expected && (message.fromE164 !== expected.fromE164 || message.kind !== expected.kind || message.text !== expected.text ||
      message.interactiveId !== expected.interactiveId || message.providerTimestamp.getTime() !== expected.providerTimestamp.getTime() ||
      message.requestsOptOut !== expected.requestsOptOut)) {
    // A provider-ID collision must not make this receipt process a different
    // sender's message, or a previously stored message with different content.
    throw new WhatsAppInboundIdentityConflictError();
  }
  if (message.processedAt) return { outcome: "duplicate" };
  if (message.requestsOptOut) {
    await markProcessed(db, message.id, now);
    return { outcome: "opted-out" };
  }
  if (message.kind !== "text" || !message.text?.trim()) {
    // Preserve the inbound event and make unsupported content visible to a
    // human; never interpret an attachment or interactive reply as a command.
    const reason = "UNSUPPORTED_MESSAGE_TYPE";
    await setHandoff(db, { senderE164: message.fromE164, reason, inboundAt: message.providerTimestamp, now });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason };
  }

  // A verified WhatsApp link is the only path that may serve buyer-scoped
  // reads. It is evaluated before legacy BuyerContact routing because a
  // linked principal is not a phone contact. Consent/opt-out checks still run
  // first, and the shared adapter re-locks the real membership.
  if (process.env.SHARED_COMMERCE_CHANNELS_ENABLED === "true") {
    const { executeWhatsAppSharedCommerceCommand } = await import("./whatsapp-shared-commerce");
    const shared = await executeWhatsAppSharedCommerceCommand(db as unknown as PrismaClient, {
      senderE164: message.fromE164,
      text: message.text,
      providerMessageId: message.providerMessageId,
    });
    if (shared.outcome === "processed") {
      await db.whatsAppConversation.upsert({
        where: { senderE164: message.fromE164 },
        create: {
          senderE164: message.fromE164,
          state: "AUTOMATED",
          basket: [],
          lastResponse: shared.response,
          lastInboundAt: message.providerTimestamp,
        },
        update: { lastResponse: shared.response, lastInboundAt: message.providerTimestamp },
      });
      await markProcessed(db, message.id, now);
      return { outcome: "processed", response: shared.response };
    }
    if (shared.outcome === "step-up-required") {
      await db.whatsAppConversation.upsert({
        where: { senderE164: message.fromE164 },
        create: {
          senderE164: message.fromE164,
          state: "AUTOMATED",
          basket: [],
          lastResponse: shared.message,
          lastInboundAt: message.providerTimestamp,
        },
        update: {
          state: "AUTOMATED",
          handoffReason: null,
          lastResponse: shared.message,
          lastInboundAt: message.providerTimestamp,
        },
      });
      await markProcessed(db, message.id, now);
      return { outcome: "processed", response: shared.message };
    }
    // Linked-channel failures must not fall back to contact-based handoff
    // routing, which could misrepresent a verified principal as a contact.
    await setHandoff(db, { senderE164: message.fromE164, reason: shared.reason, inboundAt: message.providerTimestamp, now });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason: shared.reason };
  }

  const contacts = await db.buyerContact.findMany({
    where: {
      phoneE164: message.fromE164,
      isActive: true,
      buyer: { status: "ACTIVE" },
    },
    select: {
      id: true,
      buyerId: true,
    },
    take: 2,
  });
  if (contacts.length !== 1) {
    const reason = contacts.length === 0 ? "UNMATCHED_BUYER_CONTACT" : "AMBIGUOUS_SHARED_PHONE";
    await setHandoff(db, { senderE164: message.fromE164, reason, inboundAt: message.providerTimestamp, now });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason };
  }

  const contact = contacts[0];
  const consents = await db.messagingConsent.findMany({
    where: { channel: "WHATSAPP", address: message.fromE164 },
    select: { buyerId: true, status: true },
  });
  if (await hasWhatsAppAddressOptOut(db, message.fromE164) ||
      consents.some((consent) => consent.status === "REVOKED") ||
      !consents.some((consent) => consent.buyerId === contact.buyerId && consent.status === "GRANTED")) {
    const reason = "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED";
    await setHandoff(db, { senderE164: message.fromE164, reason, inboundAt: message.providerTimestamp, now });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason };
  }

  const conversation = await db.whatsAppConversation.upsert({
    where: { senderE164: message.fromE164 },
    create: {
      senderE164: message.fromE164,
      buyerId: contact.buyerId,
      buyerContactId: contact.id,
      state: "AUTOMATED",
      basket: [],
      lastInboundAt: message.providerTimestamp,
    },
    update: { lastInboundAt: message.providerTimestamp },
  });

  if (conversation.state === "HUMAN_HANDOFF" || conversation.state === "CLOSED" ||
      conversation.buyerId !== contact.buyerId || conversation.buyerContactId !== contact.id) {
    if (conversation.state !== "HUMAN_HANDOFF") {
      await db.whatsAppConversation.update({
        where: { id: conversation.id },
        data: { state: "HUMAN_HANDOFF", handoffReason: "CONVERSATION_REQUIRES_STAFF_REVIEW" },
      });
    }
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason: conversation.handoffReason ?? "HUMAN_HANDOFF_ACTIVE" };
  }

  await db.whatsAppConversation.update({
    where: { senderE164: message.fromE164 },
    data: { state: "HUMAN_HANDOFF", handoffReason: "BUYER_AUTHORITY_UNAVAILABLE", lastResponse: null },
  });
  await markProcessed(db, message.id, now);
  return { outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" };
}


/**
 * Serialize the complete inbound decision/mutation sequence for one E.164
 * sender. The transaction-scoped advisory lock and all processor reads/writes
 * share one PostgreSQL transaction. STOP ingestion acquires the same sender
 * lock, serializing consent revocation against normal commands. Serializable
 * conflicts retry the entire unit of work.
 */
export async function processWhatsAppInboundMessage(
  db: PrismaClient,
  input: ProcessInput,
): Promise<WhatsAppConversationProcessResult> {
  const message = await db.whatsAppInboundMessage.findUnique({
    where: { providerMessageId: input.providerMessageId },
    select: { fromE164: true },
  });
  if (!message) throw new Error("WhatsApp inbound message was not durably ingested");
  if (input.expected && message.fromE164 !== input.expected.fromE164) throw new WhatsAppInboundIdentityConflictError();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${message.fromE164}, 0)) IS NULL`);
        return processWhatsAppInboundMessageUnlocked(tx, input);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      // Raw FOR SHARE/UPDATE locks surface a serialization failure as P2010 with SQLSTATE 40001.
      const retryable = error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2034" || (error.code === "P2010" && JSON.stringify(error.meta ?? {}).includes("40001")));
      if (retryable && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("WhatsApp inbound transaction retry limit exceeded");
}
