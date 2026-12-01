import { PrismaClient } from "@/generated/prisma/client";
import { isExpectedWhatsAppWebhookPhone, JATA_FOODS_WHATSAPP_NUMBER, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID } from "../integrations/whatsapp/cloud-api";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";
import { isVerifiedWhatsAppOwner, lockWhatsAppOwnerRows, type WhatsAppOwnerSession } from "./whatsapp-owner-authorization";
import { readWhatsAppOutboundControl } from "./whatsapp-outbound-control";

const MAX_RECEIPTS = 20;
const MAX_EVENTS = 500;

/**
 * Owner-only, redacted *sample*, not a global tenant dashboard. Legacy models
 * lack tenant IDs and some lack a receipt link. We scope candidates by the
 * first WABA/phone metadata, then reject the entire payload if any entry or
 * change is outside the approved channel. Nothing is inferred from a flag.
 */
export async function getWhatsAppOperationsSample(db: PrismaClient, owner: WhatsAppOwnerSession, clock: () => Date = () => new Date()) {
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, owner);
    const now = clock();
    if (!await isVerifiedWhatsAppOwner(tx, owner, now)) throw new Error("Operations unavailable");
    const candidates = await tx.whatsAppWebhookReceipt.findMany({
      where: { AND: [
        { payload: { path: ["entry", "0", "id"], equals: JATA_FOODS_WHATSAPP_WABA_ID } },
        { payload: { path: ["entry", "0", "changes", "0", "value", "metadata", "phone_number_id"], equals: JATA_FOODS_WHATSAPP_PHONE_ID } },
      ] },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }], take: MAX_RECEIPTS,
      select: { payloadHash: true, payload: true, receivedAt: true },
    });
    const scoped = candidates.filter((row) => isExpectedWhatsAppWebhookPhone(
      row.payload, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID, JATA_FOODS_WHATSAPP_NUMBER,
    ));
    const inboundIds = new Set<string>();
    const statusKeys = new Set<string>();
    const statusFilters = new Map<string, { providerMessageId: string; state: string; providerTimestamp: Date; recipientE164: string }>();
    const unhandled = { inbound: 0, statuses: 0, other: 0 };
    let eventLimitReached = false;
    for (const receipt of scoped) {
      const events = normalizeWhatsAppWebhook(receipt.payload);
      unhandled.inbound += events.unhandled.inbound;
      unhandled.statuses += events.unhandled.statuses;
      unhandled.other += events.unhandled.other;
      for (const event of events.inbound) {
        if (inboundIds.size >= MAX_EVENTS && !inboundIds.has(event.providerMessageId)) { eventLimitReached = true; continue; }
        inboundIds.add(event.providerMessageId);
      }
      for (const event of events.statuses) {
        const key = JSON.stringify([event.providerMessageId, event.state, event.timestamp.toISOString(), event.recipientE164]);
        if (statusKeys.size >= MAX_EVENTS && !statusKeys.has(key)) { eventLimitReached = true; continue; }
        statusKeys.add(key); statusFilters.set(key, { providerMessageId: event.providerMessageId, state: event.state, providerTimestamp: event.timestamp, recipientE164: event.recipientE164 });
      }
    }
    const [inboundRows, statusRows, outboxRows, outboundControl, lastWorker, scopeAudits] = await Promise.all([
      tx.whatsAppInboundMessage.findMany({ where: { providerMessageId: { in: [...inboundIds] } },
        select: { processedAt: true, processError: true, requestsOptOut: true } }),
      tx.whatsAppDeliveryStatusEvent.findMany({ where: { OR: [...statusFilters.values()] },
        select: { providerMessageId: true, state: true, providerTimestamp: true, recipientE164: true } }),
      tx.outboxEvent.findMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received",
        aggregateId: { in: scoped.map((row) => row.payloadHash) } },
        select: { id: true, processedAt: true, deadLetteredAt: true, attempts: true, leaseExpiresAt: true, lastError: true } }),
      readWhatsAppOutboundControl(tx),
      tx.auditEvent.findFirst({ where: { action: "WHATSAPP_WORKER_COMPLETED", entityType: "WhatsAppChannel", entityId: "jata-foods-approved-channel" },
        orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      tx.auditEvent.findMany({ where: { action: "WHATSAPP_UNHANDLED_WEBHOOK", entityType: "WhatsAppWebhookReceipt",
        entityId: { in: scoped.map((row) => row.payloadHash) } },
        select: { entityId: true, metadata: true }, take: MAX_RECEIPTS * 4 }),
    ]);
    // The normalizer cannot see excluded or unsupported fragments in the
    // projected messages. Include their recorded audit counts in this sample.
    const seenAudits = new Set<string>();
    for (const audit of scopeAudits) {
      if (seenAudits.has(audit.entityId)) continue;
      seenAudits.add(audit.entityId);
      const data = audit.metadata && typeof audit.metadata === "object" && !Array.isArray(audit.metadata) ? audit.metadata : {};
      for (const key of ["unsupportedScopedCount", "unscopedCount", "sanitizedCount", "credentialReviewCount"] as const) {
        const value = data[key];
        if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) unhandled.inbound += value;
      }
    }
    const deliveries = { sent: 0, delivered: 0, read: 0, failed: 0 };
    for (const row of statusRows) {
      const key = JSON.stringify([row.providerMessageId, row.state, row.providerTimestamp.toISOString(), row.recipientE164]);
      if (statusKeys.has(key) && (row.state === "sent" || row.state === "delivered" || row.state === "read" || row.state === "failed")) deliveries[row.state] += 1;
    }
    const queue = { processed: 0, pending: 0, leased: 0, deadLettered: 0, withRetryAttempts: 0, withRecordedError: 0 };
    for (const row of outboxRows) {
      if (row.processedAt) queue.processed += 1;
      else if (row.deadLetteredAt) queue.deadLettered += 1;
      else { queue.pending += 1; if (row.leaseExpiresAt && row.leaseExpiresAt > now) queue.leased += 1; }
      if (row.attempts > 1) queue.withRetryAttempts += 1;
      if (row.lastError) queue.withRecordedError += 1;
    }
    // Do not return a sample if a session or MFA challenge expired during the
    // reads. The owner/session/MFA row locks order concurrent revocation.
    if (!await isVerifiedWhatsAppOwner(tx, owner, clock())) throw new Error("Operations unavailable");
    await tx.auditEvent.create({ data: {
      actorId: owner.actorStaffUserId, action: "WHATSAPP_OPERATIONS_VIEWED", entityType: "WhatsAppChannel",
      entityId: "jata-foods-approved-channel", metadata: { sampledReceipts: scoped.length }, createdAt: now,
    } });
    if (!await isVerifiedWhatsAppOwner(tx, owner, clock())) throw new Error("Operations unavailable");
    return {
      observedAt: now, connection: "UNKNOWN" as const, outboundControl, lastWorkerCompletedAt: lastWorker?.createdAt ?? null,
      scope: "approved-channel-receipt-sample" as const,
      sample: { candidateLimit: MAX_RECEIPTS, eventLimit: MAX_EVENTS, candidateLimitReached: candidates.length === MAX_RECEIPTS,
        eventLimitReached, scopedReceipts: scoped.length, latestReceivedAt: scoped[0]?.receivedAt ?? null },
      inbound: { persisted: inboundRows.length, processed: inboundRows.filter((r) => r.processedAt).length,
        pending: inboundRows.filter((r) => !r.processedAt).length, withRecordedError: inboundRows.filter((r) => r.processError).length,
        optOuts: inboundRows.filter((r) => r.requestsOptOut).length },
      deliveryStatusEvents: deliveries, queue, deadLetterEventIds: outboxRows.filter((r) => !r.processedAt && r.deadLetteredAt).map((r) => r.id), unhandled,
      unavailable: ["live connection", "full historical totals", "unsupported-only receipts outside this sample", "duplicate delivery attempts", "continuous worker health", "tenant-isolated conversation and order metrics", "outbound attempts outside this receipt sample", "incident ledger"],
    };
  }, { maxWait: 5000, timeout: 15_000 });
}
