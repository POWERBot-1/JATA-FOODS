import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  JATA_FOODS_WHATSAPP_NUMBER,
  isExpectedWhatsAppWebhookPhone,
  normalizeWhatsAppE164,
  verifyWhatsAppWebhookSignature,
} from "../integrations/whatsapp/cloud-api";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";

export class WhatsAppWebhookIngestError extends Error {
  constructor(readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD" | "PHONE_MISMATCH" | "PERSISTENCE_FAILURE") {
    super(code);
    this.name = "WhatsAppWebhookIngestError";
  }
}

export async function ingestVerifiedWhatsAppWebhook(
  db: PrismaClient,
  input: {
    rawBody: Uint8Array;
    signatureHeader: string | null;
    appSecret: string;
    businessPhoneE164: string;
    phoneNumberId: string;
  },
): Promise<"accepted" | "duplicate"> {
  if (!verifyWhatsAppWebhookSignature(input.rawBody, input.signatureHeader, input.appSecret)) {
    throw new WhatsAppWebhookIngestError("INVALID_SIGNATURE");
  }

  let payload: unknown;
  let events: ReturnType<typeof normalizeWhatsAppWebhook>;
  try {
    payload = JSON.parse(Buffer.from(input.rawBody).toString("utf8"));
    events = normalizeWhatsAppWebhook(payload);
  } catch {
    throw new WhatsAppWebhookIngestError("INVALID_PAYLOAD");
  }

  try {
    if (normalizeWhatsAppE164(input.businessPhoneE164) !== JATA_FOODS_WHATSAPP_NUMBER ||
        !isExpectedWhatsAppWebhookPhone(payload, input.phoneNumberId)) {
      throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
    }
  } catch (error) {
    if (error instanceof WhatsAppWebhookIngestError) throw error;
    throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
  }

  const payloadHash = createHash("sha256").update(input.rawBody).digest("hex");
  try {
    await db.$transaction(async (tx) => {
      await tx.whatsAppWebhookReceipt.create({
        data: { payloadHash, payload: payload as Prisma.InputJsonValue },
      });
      await tx.outboxEvent.create({
        data: {
          aggregateType: "WHATSAPP_WEBHOOK",
          aggregateId: payloadHash,
          eventType: "whatsapp.webhook.received",
          payload: payload as Prisma.InputJsonValue,
        },
      });

      if (events.inbound.length > 0) {
        await tx.whatsAppInboundMessage.createMany({
          data: events.inbound.map((event) => ({
            providerMessageId: event.providerMessageId,
            fromE164: event.fromE164,
            profileName: event.profileName,
            kind: event.kind,
            text: event.text,
            interactiveId: event.interactiveId,
            providerTimestamp: event.timestamp,
            requestsOptOut: event.requestsOptOut,
          })),
          skipDuplicates: true,
        });
      }

      // STOP-style requests revoke the sender address across every matching
      // consent record, even if the phone is shared by multiple buyer accounts.
      // This avoids sending to an opted-out number when identity is ambiguous.
      const optOutSenders = [...new Set(
        events.inbound.filter((event) => event.requestsOptOut).map((event) => event.fromE164),
      )];
      // Use the same transaction-scoped sender lock as inbound processing.
      // Sorting provides a stable lock acquisition order for multi-sender payloads.
      optOutSenders.sort();
      for (const address of optOutSenders) {
        await tx.$queryRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${address}, 0)) IS NULL`,
        );
        const capturedAt = new Date();
        await tx.messagingConsent.updateMany({
          where: { channel: "WHATSAPP", address },
          data: { status: "REVOKED", capturedAt, source: "WHATSAPP_INBOUND_OPT_OUT" },
        });
        const contacts = await tx.buyerContact.findMany({
          where: { phoneE164: address },
          select: { buyerId: true },
        });
        const buyerIds = [...new Set(contacts.map((contact) => contact.buyerId))];
        for (const buyerId of buyerIds) {
          await tx.messagingConsent.upsert({
            where: { buyerId_channel_address: { buyerId, channel: "WHATSAPP", address } },
            update: { status: "REVOKED", capturedAt, source: "WHATSAPP_INBOUND_OPT_OUT" },
            create: {
              buyerId,
              channel: "WHATSAPP",
              address,
              status: "REVOKED",
              capturedAt,
              source: "WHATSAPP_INBOUND_OPT_OUT",
            },
          });
        }
      }

      if (events.statuses.length > 0) {
        await tx.whatsAppDeliveryStatusEvent.createMany({
          data: events.statuses.map((event) => ({
            providerMessageId: event.providerMessageId,
            recipientE164: event.recipientE164,
            state: event.state,
            providerTimestamp: event.timestamp,
            errorCode: event.errorCode,
          })),
          skipDuplicates: true,
        });
      }
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return "duplicate";
    }
    throw new WhatsAppWebhookIngestError("PERSISTENCE_FAILURE");
  }
  return "accepted";
}
