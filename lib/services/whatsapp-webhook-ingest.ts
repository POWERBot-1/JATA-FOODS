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
import { redactWhatsAppLinkCredentials, whatsappLinkToken } from "../integrations/whatsapp/redact-link-credentials";
import { scopeWhatsAppWebhook, type ScopedWhatsAppWebhook } from "../integrations/whatsapp/scope-webhook";
import { lockWhatsAppUnhandledForWrite } from "./whatsapp-unhandled-boundary";
import { lockWhatsAppAddress, revokeWhatsAppAddressConsent } from "./whatsapp-consent";
import { completeVerifiedWhatsAppLinks, customerWhatsAppDatabaseNow, lockWhatsAppLinkAuthorities,
  prepareWhatsAppLinkCandidates } from "./customer-whatsapp-webhook-linking";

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
  const rawEvents = normalizeWhatsAppWebhook(scoped.payload);
  // The signed bytes are used only for verification/hash and never persisted.
  // Even malformed or unsupported fragments must not retain LINK bearers.
  const redacted = redactWhatsAppLinkCredentials(scoped.payload);
  const payload = redacted.payload;
  const events = normalizeWhatsAppWebhook(payload);
  const nonCommandRedactions = rawEvents.inbound.filter((event) => event.text !== redacted.redactText(event.text) &&
    !whatsappLinkToken(event.text)).length;
  const linkCandidates = prepareWhatsAppLinkCandidates(rawEvents.inbound, events.inbound, redacted.redactText);
  const tooManyLinks = linkCandidates.length > 128;
  // An unsupported, unattributable, structurally altered or unusually large
  // link fragment might contain an opt-out. Keep outbound blocked for review.
  const reviewInboundCount = Math.max(rawEvents.unhandled.inbound, events.unhandled.inbound) + scoped.unsupportedScopedCount +
    scoped.unscopedCount + scoped.sanitizedCount + redacted.reviewCount + nonCommandRedactions + (tooManyLinks ? 1 : 0);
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
            otherCount: events.unhandled.other, explicitOptOutCount: rawEvents.unhandled.explicitOptOut,
            unsupportedScopedCount: scoped.unsupportedScopedCount, unscopedCount: scoped.unscopedCount,
            sanitizedCount: scoped.sanitizedCount, foreignCount: scoped.foreignCount,
            credentialReviewCount: redacted.reviewCount + nonCommandRedactions + (tooManyLinks ? 1 : 0) },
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
            text: event.text,
            interactiveId: event.interactiveId,
            providerTimestamp: event.timestamp,
            requestsOptOut: event.requestsOptOut,
          })),
          skipDuplicates: true,
        });
      }

      // Link proof is considered only after signature and exact channel scope.
      // Lock sessions/principals first, then acquire the union of link and STOP
      // sender locks in one stable order. Redacted structural anomalies never link.
      const optOutSenders = [...new Set([
        ...rawEvents.inbound.filter((event) => event.requestsOptOut).map((event) => event.fromE164),
        ...rawEvents.unhandledOptOutAddresses,
      ])].sort();
      const prepared = await lockWhatsAppLinkAuthorities(tx,
        redacted.reviewCount > 0 || tooManyLinks ? [] : linkCandidates);
      for (const address of [...new Set([...optOutSenders, ...prepared.addresses])].sort()) await lockWhatsAppAddress(tx, address);
      const { linkedCount, mustCommitBefore } = await completeVerifiedWhatsAppLinks(tx, prepared);
      if (linkedCount > 0) {
        await tx.auditEvent.create({ data: {
          action: "CUSTOMER_WHATSAPP_IDENTITY_LINKED", entityType: "WhatsAppIdentityLink",
          entityId: payloadHash, metadata: { linkedCount },
        } });
      }

      // STOP still revokes every matching consent even if identity is ambiguous.
      for (const address of optOutSenders) {
        await revokeWhatsAppAddressConsent(tx, address, "WHATSAPP_INBOUND_OPT_OUT", new Date());
      }
      if (optOutSenders.length > 0) {
        // A receipt-correlated audit contains counts only, never addresses or text.
        await tx.auditEvent.create({ data: {
          action: "WHATSAPP_INBOUND_OPT_OUT", entityType: "WhatsAppWebhookReceipt", entityId: payloadHash,
          metadata: { addressCount: optOutSenders.length, malformedAddressCount: rawEvents.unhandledOptOutAddresses.length },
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
      if (mustCommitBefore && await customerWhatsAppDatabaseNow(tx) >= mustCommitBefore) {
        // Roll back links and the receipt together; the provider can retry and
        // an expired challenge will then be ignored without losing any STOP.
        throw new Error("WhatsApp link authorization expired");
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
