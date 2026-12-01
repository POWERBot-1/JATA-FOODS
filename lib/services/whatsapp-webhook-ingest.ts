import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  JATA_FOODS_WHATSAPP_NUMBER,
  JATA_FOODS_WHATSAPP_PHONE_ID,
  JATA_FOODS_WHATSAPP_WABA_ID,
  isExpectedWhatsAppWebhookPhone,
  normalizeWhatsAppE164,
  verifyWhatsAppWebhookSignature,
} from "../integrations/whatsapp/cloud-api";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";
import { lockWhatsAppUnhandledForWrite } from "./whatsapp-unhandled-boundary";
import { lockWhatsAppAddress, revokeWhatsAppAddressConsent } from "./whatsapp-consent";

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
    wabaId: string;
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
    const businessPhone = normalizeWhatsAppE164(input.businessPhoneE164);
    if (businessPhone !== JATA_FOODS_WHATSAPP_NUMBER ||
        input.phoneNumberId !== JATA_FOODS_WHATSAPP_PHONE_ID || input.wabaId !== JATA_FOODS_WHATSAPP_WABA_ID ||
        !isExpectedWhatsAppWebhookPhone(payload, input.phoneNumberId, input.wabaId, businessPhone)) {
      throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
    }
  } catch (error) {
    if (error instanceof WhatsAppWebhookIngestError) throw error;
    throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
  }

  const payloadHash = createHash("sha256").update(input.rawBody).digest("hex");
  try {
    await db.$transaction(async (tx) => {
      // Lock before address locks, matching the outbound path. An inbound whose
      // identity cannot be resolved may be an opt-out and blocks later sends.
      if (events.unhandled.inbound > 0) await lockWhatsAppUnhandledForWrite(tx);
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
      if (events.unhandled.inbound > 0 || events.unhandled.statuses > 0 || events.unhandled.other > 0) {
        // Keep the verified raw receipt for owner review. No phone, message
        // text, business-scoped user ID, or provider error is copied to audit.
        await tx.auditEvent.create({ data: {
          action: "WHATSAPP_UNHANDLED_WEBHOOK", entityType: "WhatsAppWebhookReceipt", entityId: payloadHash,
          metadata: { inboundCount: events.unhandled.inbound, statusCount: events.unhandled.statuses,
            otherCount: events.unhandled.other, explicitOptOutCount: events.unhandled.explicitOptOut },
        } });
      }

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
      const optOutSenders = [...new Set([
        ...events.inbound.filter((event) => event.requestsOptOut).map((event) => event.fromE164),
        ...events.unhandledOptOutAddresses,
      ])];
      // Use the same transaction-scoped sender lock as inbound processing.
      // Sorting provides a stable lock acquisition order for multi-sender payloads.
      optOutSenders.sort();
      for (const address of optOutSenders) {
        await lockWhatsAppAddress(tx, address);
        await revokeWhatsAppAddressConsent(tx, address, "WHATSAPP_INBOUND_OPT_OUT", new Date());
      }
      if (optOutSenders.length > 0) {
        // A receipt-correlated audit contains counts only, never addresses or text.
        await tx.auditEvent.create({ data: {
          action: "WHATSAPP_INBOUND_OPT_OUT", entityType: "WhatsAppWebhookReceipt", entityId: payloadHash,
          metadata: { addressCount: optOutSenders.length, malformedAddressCount: events.unhandledOptOutAddresses.length },
        } });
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
    }, { maxWait: 5000, timeout: 20_000 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      // A unique error elsewhere in the transaction is not proof that this
      // receipt committed. Acknowledge only after verifying the exact hash.
      try {
        const receipt = await db.whatsAppWebhookReceipt.findUnique({ where: { payloadHash }, select: { id: true } });
        if (receipt) return "duplicate";
      } catch { /* fail closed and ask Meta to retry */ }
    }
    throw new WhatsAppWebhookIngestError("PERSISTENCE_FAILURE");
  }
  return "accepted";
}
