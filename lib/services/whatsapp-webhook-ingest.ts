import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  JATA_FOODS_WHATSAPP_NUMBER,
  JATA_FOODS_WHATSAPP_PHONE_ID,
  JATA_FOODS_WHATSAPP_WABA_ID,
  normalizeWhatsAppE164,
  verifyWhatsAppWebhookSignature,
} from "../integrations/whatsapp/cloud-api";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";
import { scopeWhatsAppWebhook, type ScopedWhatsAppWebhook } from "../integrations/whatsapp/scope-webhook";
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

  let rawPayload: unknown;
  try {
    // Do not silently repair invalid UTF-8 into fabricated provider data.
    rawPayload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody));
  } catch {
    throw new WhatsAppWebhookIngestError("INVALID_PAYLOAD");
  }

  let businessPhone: string;
  try { businessPhone = normalizeWhatsAppE164(input.businessPhoneE164); }
  catch { throw new WhatsAppWebhookIngestError("PHONE_MISMATCH"); }
  if (businessPhone !== JATA_FOODS_WHATSAPP_NUMBER || input.phoneNumberId !== JATA_FOODS_WHATSAPP_PHONE_ID ||
      input.wabaId !== JATA_FOODS_WHATSAPP_WABA_ID) throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");

  let scoped: ScopedWhatsAppWebhook | null;
  try { scoped = scopeWhatsAppWebhook(rawPayload, input.phoneNumberId, input.wabaId, businessPhone); }
  catch { throw new WhatsAppWebhookIngestError("INVALID_PAYLOAD"); }
  if (!scoped) throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
  const payload = scoped.payload;
  const events = normalizeWhatsAppWebhook(payload);
  // An unsupported or unattributable change might contain an opt-out. A
  // sanitized value also requires review; do not silently unblock sending.
  const reviewInboundCount = events.unhandled.inbound + scoped.unsupportedScopedCount + scoped.unscopedCount + scoped.sanitizedCount;
  const payloadHash = createHash("sha256").update(input.rawBody).digest("hex");
  try {
    await db.$transaction(async (tx) => {
      // Lock before address locks, matching the outbound path. An inbound whose
      // identity cannot be resolved may be an opt-out and blocks later sends.
      if (reviewInboundCount > 0) await lockWhatsAppUnhandledForWrite(tx);
      await tx.whatsAppWebhookReceipt.create({
        data: { payloadHash, payload: payload as Prisma.InputJsonValue },
      });
      // Unsupported-only scoped callbacks have no supported worker events;
      // their receipt and review blocker are sufficient and remain durable.
      if (scoped.messageChangeCount > 0) await tx.outboxEvent.create({
        data: {
          aggregateType: "WHATSAPP_WEBHOOK",
          aggregateId: payloadHash,
          eventType: "whatsapp.webhook.received",
          payload: { receiptHash: payloadHash },
        },
      });
      if (reviewInboundCount > 0 || events.unhandled.statuses > 0 || events.unhandled.other > 0) {
        // Only a scoped/sanitized projection is retained; audit has counts,
        // never phone, message text, scoped user ID or provider error text.
        await tx.auditEvent.create({ data: {
          action: "WHATSAPP_UNHANDLED_WEBHOOK", entityType: "WhatsAppWebhookReceipt", entityId: payloadHash,
          metadata: { inboundCount: reviewInboundCount, statusCount: events.unhandled.statuses,
            otherCount: events.unhandled.other, explicitOptOutCount: events.unhandled.explicitOptOut,
            unsupportedScopedCount: scoped.unsupportedScopedCount, unscopedCount: scoped.unscopedCount,
            sanitizedCount: scoped.sanitizedCount, foreignCount: scoped.foreignCount },
        } });
      } else if (scoped.foreignCount > 0) {
        await tx.auditEvent.create({ data: {
          action: "WHATSAPP_FOREIGN_WEBHOOK_EXCLUDED", entityType: "WhatsAppWebhookReceipt", entityId: payloadHash,
          metadata: { foreignCount: scoped.foreignCount },
        } });
      }

      if (events.inbound.length > 0) {
        await tx.whatsAppInboundMessage.createMany({
          data: events.inbound.map((event) => ({
            providerMessageId: event.providerMessageId,
            fromE164: event.fromE164,
            profileName: event.profileName,
            kind: event.kind,
            text: event.text && /^LINK [A-Za-z0-9_-]{32}$/.test(event.text.trim()) ? "[WHATSAPP_LINK_CHALLENGE]" : event.text,
            interactiveId: event.interactiveId,
            providerTimestamp: event.timestamp,
            requestsOptOut: event.requestsOptOut,
          })),
          skipDuplicates: true,
        });
      }

      // A link token is accepted only inside this transaction, after the
      // raw Meta signature, WABA, phone-number ID and business-number scope passed.
      // The sender must match the phone selected by the authenticated customer.
      let linkedCount = 0;
      for (const event of events.inbound) {
        const match = event.kind === "text" ? /^LINK ([A-Za-z0-9_-]{32})$/.exec((event.text ?? "").trim()) : null;
        if (!match) continue;
        const tokenHash = createHash("sha256").update(match[1], "utf8").digest("hex");
        const challenge = await tx.commerceWhatsAppLinkChallenge.findFirst({
          where: { tokenHash, phoneE164: event.fromE164, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
          select: { id: true, principalId: true },
        });
        if (!challenge) continue;
        const consumed = await tx.commerceWhatsAppLinkChallenge.updateMany({
          where: { id: challenge.id, tokenHash, phoneE164: event.fromE164, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
          data: { consumedAt: new Date() },
        });
        if (consumed.count !== 1) continue;
        const existing = await tx.commerceWhatsAppIdentity.findUnique({
          where: { phoneE164: event.fromE164 }, select: { id: true, principalId: true, revokedAt: true },
        });
        if (!existing) {
          await tx.commerceWhatsAppIdentity.create({
            data: { principalId: challenge.principalId, phoneE164: event.fromE164, verifiedAt: new Date() },
          });
          linkedCount += 1;
        } else if (existing.principalId === challenge.principalId) {
          if (existing.revokedAt) await tx.commerceWhatsAppIdentity.update({
            where: { id: existing.id }, data: { revokedAt: null, verifiedAt: new Date() },
          });
          linkedCount += 1;
        }
        // A phone already owned by another principal is never reassigned here.
        await tx.whatsAppInboundMessage.updateMany({
          where: { providerMessageId: event.providerMessageId, processedAt: null },
          data: { processedAt: new Date() },
        });
      }
      if (linkedCount > 0) {
        await tx.auditEvent.create({ data: {
          action: "CUSTOMER_WHATSAPP_IDENTITY_LINKED", entityType: "WhatsAppIdentityLink",
          entityId: payloadHash, metadata: { linkedCount },
        } });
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
