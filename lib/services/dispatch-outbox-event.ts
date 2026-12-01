import { PrismaClient } from "@prisma/client";
import type { ClaimedOutboxEvent } from "./outbox-lease";

export class UnsupportedOutboxEventError extends Error {
  constructor(eventType: string) {
    super(`Unsupported outbox event type: ${eventType}`);
    this.name = "UnsupportedOutboxEventError";
  }
}

/**
 * Acknowledge only webhook receipts whose durable inbox/status rows were
 * committed atomically by ingestVerifiedWhatsAppWebhook. This is deliberately
 * not a buyer conversation processor and never sends a WhatsApp message.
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
    select: { id: true },
  });
  if (!receipt) {
    throw new Error("Durable WhatsApp webhook receipt is missing");
  }
  return "acknowledged";
}
