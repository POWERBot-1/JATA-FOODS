import { createHash } from "node:crypto";
import { PrismaClient } from "@/generated/prisma/client";
import type { ClaimedOutboxEvent } from "./outbox-lease";
import { isExpectedWhatsAppWebhookPhone, JATA_FOODS_WHATSAPP_NUMBER, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID } from "../integrations/whatsapp/cloud-api";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";
import { processWhatsAppInboundMessage, WhatsAppInboundIdentityConflictError } from "./process-whatsapp-inbound-message";

export class UnsupportedOutboxEventError extends Error {
  constructor(eventType: string) {
    super(`Unsupported outbox event type: ${eventType}`);
    this.name = "UnsupportedOutboxEventError";
  }
}

function contentDigest(value: string | null): string | null {
  return value === null ? null : createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Process only durable inbound WhatsApp messages from a verified webhook.
 * Delivery-status events are intentionally append-only and do not mutate
 * order, payment or fulfilment state. This handler never sends a message.
 */
export async function dispatchOutboxEvent(
  db: PrismaClient,
  event: ClaimedOutboxEvent,
): Promise<"acknowledged"> {
  if (event.eventType !== "whatsapp.webhook.received" ||
      event.aggregateType !== "WHATSAPP_WEBHOOK" ||
      !/^[a-f0-9]{64}$/.test(event.aggregateId)) {
    throw new UnsupportedOutboxEventError(event.eventType);
  }

  const receipt = await db.whatsAppWebhookReceipt.findUnique({
    where: { payloadHash: event.aggregateId },
    select: { id: true, payload: true },
  });
  if (!receipt) throw new Error("Durable WhatsApp webhook receipt is missing");
  // Legacy rows predate the WABA check; never dispatch a foreign or mixed row.
  if (!isExpectedWhatsAppWebhookPhone(receipt.payload, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID, JATA_FOODS_WHATSAPP_NUMBER)) {
    throw new Error("Durable WhatsApp receipt is outside the approved account");
  }

  const normalized = normalizeWhatsAppWebhook(receipt.payload);
  const blockedSenders = new Set<string>();
  let failed = false;
  for (const inbound of normalized.inbound) {
    // Preserve this callback's order for one sender after a failure, while a
    // different sender can still reach its own durable terminal state.
    if (blockedSenders.has(inbound.fromE164)) { failed = true; continue; }
    const expected = { fromE164: inbound.fromE164, kind: inbound.kind, text: inbound.text, interactiveId: inbound.interactiveId,
      providerTimestamp: inbound.timestamp, requestsOptOut: inbound.requestsOptOut };
    try {
      // The receipt and inbound row use the same credential-redacted text.
      // Always compare the complete identity/content before honoring processedAt.
      await processWhatsAppInboundMessage(db, { providerMessageId: inbound.providerMessageId, expected });
    } catch (error) {
      failed = true;
      blockedSenders.add(inbound.fromE164);
      try {
        // Even a transient read failure can precede discovery of a provider-ID
        // collision. Match content atomically without sending plaintext to the
        // error update or storing it in an audit/error field.
        if (!(error instanceof WhatsAppInboundIdentityConflictError)) {
          const textDigest = contentDigest(inbound.text);
          const interactiveDigest = contentDigest(inbound.interactiveId);
          await db.$executeRaw`
            UPDATE "WhatsAppInboundMessage" SET "processError" = 'INBOUND_PROCESSING_FAILED'
            WHERE "providerMessageId" = ${inbound.providerMessageId} AND "fromE164" = ${inbound.fromE164}
              AND kind = ${inbound.kind} AND "providerTimestamp" = ${inbound.timestamp}
              AND "requestsOptOut" = ${inbound.requestsOptOut} AND "processedAt" IS NULL
              AND (CASE WHEN text IS NULL THEN NULL ELSE encode(sha256(convert_to(text, 'UTF8')), 'hex') END)
                IS NOT DISTINCT FROM ${textDigest}
              AND (CASE WHEN "interactiveId" IS NULL THEN NULL ELSE encode(sha256(convert_to("interactiveId", 'UTF8')), 'hex') END)
                IS NOT DISTINCT FROM ${interactiveDigest}`;
        }
      } catch { /* a later outbox retry remains required */ }
    }
  }
  if (failed) throw new Error("WHATSAPP_INBOUND_PROCESSING_FAILED");
  // Status callbacks remain append-only records; they cannot advance orders,
  // mark payments paid, or change delivery state.
  return "acknowledged";
}
