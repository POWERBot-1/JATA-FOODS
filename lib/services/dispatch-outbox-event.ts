import { PrismaClient } from "@/generated/prisma/client";
import type { ClaimedOutboxEvent } from "./outbox-lease";
import { isExpectedWhatsAppWebhookPhone, JATA_FOODS_WHATSAPP_NUMBER, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID } from "../integrations/whatsapp/cloud-api";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";

export class UnsupportedOutboxEventError extends Error {
  constructor(eventType: string) {
    super(`Unsupported outbox event type: ${eventType}`);
    this.name = "UnsupportedOutboxEventError";
  }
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
  for (const inbound of normalized.inbound) {
    try {
      await processWhatsAppInboundMessage(db, { providerMessageId: inbound.providerMessageId });
    } catch (error) {
      // Persist only a bounded category, never provider text, exception messages,
      // tokens, phone numbers, or webhook payload data.
      await db.whatsAppInboundMessage.updateMany({
        where: { providerMessageId: inbound.providerMessageId, processedAt: null },
        data: { processError: "INBOUND_PROCESSING_FAILED" },
      });
      throw error;
    }
  }
  // Status callbacks remain append-only records; they cannot advance orders,
  // mark payments paid, or change delivery state.
  return "acknowledged";
}
