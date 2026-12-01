import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isVerifiedWhatsAppOwner, lockWhatsAppOwnerRows, type WhatsAppOwnerSession } from "./whatsapp-owner-authorization";
import { lockWhatsAppUnhandledForWrite } from "./whatsapp-unhandled-boundary";
import { normalizeWhatsAppWebhook } from "../integrations/whatsapp/normalize-webhook";
import { lockWhatsAppAddress, revokeWhatsAppAddressConsent } from "./whatsapp-consent";

export class WhatsAppUnhandledAccessError extends Error {
  constructor() { super("WhatsApp review unavailable"); this.name = "WhatsAppUnhandledAccessError"; }
}

async function authorize(tx: Prisma.TransactionClient, principal: WhatsAppOwnerSession, clock: () => Date) {
  if (!await isVerifiedWhatsAppOwner(tx, principal, clock())) throw new WhatsAppUnhandledAccessError();
}

/** Bounded owner-only index of durable receipts containing unsupported events. */
export async function listUnhandledWhatsAppReceipts(db: PrismaClient, principal: WhatsAppOwnerSession, clock: () => Date = () => new Date()) {
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, principal);
    await authorize(tx, principal, clock);
    // Oldest unresolved receipts first. Reviewed entries must not crowd older
    // blockers out of a bounded list, even after more than 25 events.
    const rows = await tx.$queryRaw<Array<{ entityId: string; metadata: Prisma.JsonValue | null; createdAt: Date }>>(Prisma.sql`
      SELECT pending."entityId", pending."metadata", pending."createdAt"
      FROM "AuditEvent" AS pending
      WHERE pending."action" = 'WHATSAPP_UNHANDLED_WEBHOOK'
        AND pending."entityType" = 'WhatsAppWebhookReceipt'
        AND NOT EXISTS (
          SELECT 1 FROM "AuditEvent" AS reviewed
          WHERE reviewed."action" = 'WHATSAPP_UNHANDLED_REVIEWED'
            AND reviewed."entityType" = 'WhatsAppWebhookReceipt'
            AND reviewed."entityId" = pending."entityId"
        )
      ORDER BY pending."createdAt" ASC, pending."id" ASC
      LIMIT 25
    `);
    await authorize(tx, principal, clock);
    await tx.auditEvent.create({ data: { actorId: principal.actorStaffUserId, action: "WHATSAPP_UNHANDLED_INDEX_VIEWED",
      entityType: "WhatsAppChannel", entityId: "jata-foods-approved-channel", metadata: { returnedCount: rows.length } } });
    await authorize(tx, principal, clock);
    return rows;
  }, { maxWait: 5000, timeout: 15_000 });
}

/** The verified, possibly redacted projection may contain personal data; return it only to the owner. */
export async function getUnhandledWhatsAppReceipt(db: PrismaClient, principal: WhatsAppOwnerSession, hash: string, clock: () => Date = () => new Date()) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new WhatsAppUnhandledAccessError();
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, principal);
    await authorize(tx, principal, clock);
    const audit = await tx.auditEvent.findFirst({ where: {
      action: "WHATSAPP_UNHANDLED_WEBHOOK", entityType: "WhatsAppWebhookReceipt", entityId: hash,
    }, select: { id: true } });
    if (!audit) throw new WhatsAppUnhandledAccessError();
    const receipt = await tx.whatsAppWebhookReceipt.findUnique({
      where: { payloadHash: hash }, select: { payload: true, receivedAt: true },
    });
    if (!receipt) throw new WhatsAppUnhandledAccessError();
    await authorize(tx, principal, clock);
    await tx.auditEvent.create({ data: { actorId: principal.actorStaffUserId, action: "WHATSAPP_UNHANDLED_RECEIPT_VIEWED",
      entityType: "WhatsAppWebhookReceipt", entityId: hash, metadata: { view: "OWNER_REVIEW" } } });
    await authorize(tx, principal, clock);
    return receipt;
  }, { maxWait: 5000, timeout: 15_000 });
}

/**
 * Explicit owner attestation after investigating the receipt and resolving any
 * opt-out/identity issue. This never grants consent or sends a message. An
 * unidentifiable STOP must not be marked reviewed until its recipient is
 * resolved and any required consent revocation has actually been recorded.
 */
export async function acknowledgeUnhandledWhatsAppReceipt(
  db: PrismaClient,
  principal: WhatsAppOwnerSession,
  hash: string,
  confirmedConsentAndIdentityReviewed: boolean,
  revokeAddresses: string[] = [],
  confirmedRedactedFragmentsReviewed = false,
  clock: () => Date = () => new Date(),
) {
  if (!/^[a-f0-9]{64}$/.test(hash) || confirmedConsentAndIdentityReviewed !== true ||
      typeof confirmedRedactedFragmentsReviewed !== "boolean" ||
      !Array.isArray(revokeAddresses) || revokeAddresses.length > 20 ||
      revokeAddresses.some((address) => typeof address !== "string" || !/^\+[1-9]\d{7,14}$/.test(address))) {
    throw new WhatsAppUnhandledAccessError();
  }
  return db.$transaction(async (tx) => {
    // Match the send path's lock order: authorization rows, global boundary,
    // then sorted address locks. Revocation committed first must be observed.
    await lockWhatsAppOwnerRows(tx, principal);
    await authorize(tx, principal, clock);
    await lockWhatsAppUnhandledForWrite(tx);
    await authorize(tx, principal, clock);
    const where = { entityType: "WhatsAppWebhookReceipt", entityId: hash };
    const pending = await tx.auditEvent.findFirst({ where: { ...where, action: "WHATSAPP_UNHANDLED_WEBHOOK" }, select: { id: true, metadata: true } });
    if (!pending) throw new WhatsAppUnhandledAccessError();
    const reviewed = await tx.auditEvent.findFirst({ where: { ...where, action: "WHATSAPP_UNHANDLED_REVIEWED" }, select: { id: true } });
    if (reviewed) {
      await authorize(tx, principal, clock);
      return { hash, reviewed: true, replayed: true };
    }
    const metadata = pending.metadata && typeof pending.metadata === "object" && !Array.isArray(pending.metadata) ? pending.metadata : {};
    const count = (key: string): number => {
      const value = metadata[key];
      if (value === undefined) return 0; // legacy receipts did not contain these fields
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new WhatsAppUnhandledAccessError();
      return value;
    };
    const hasRedactedFragments = count("unscopedCount") > 0 || count("sanitizedCount") > 0 || count("credentialReviewCount") > 0;
    // The stored projection cannot show redacted contents. The owner must
    // explicitly attest an independent investigation, not merely review JSON.
    if (hasRedactedFragments && !confirmedRedactedFragmentsReviewed) throw new WhatsAppUnhandledAccessError();
    // The source receipt must still exist for the owner to have reviewed it.
    const receipt = await tx.whatsAppWebhookReceipt.findUnique({ where: { payloadHash: hash }, select: { payload: true } });
    if (!receipt) throw new WhatsAppUnhandledAccessError();
    const events = normalizeWhatsAppWebhook(receipt.payload);
    // Each identifiable STOP needs an owner-resolved address; duplicates are
    // allowed if several STOP events belong to the same person. Unknown forms
    // still require the owner's explicit confirmation after manual review.
    if (revokeAddresses.length < events.unhandled.explicitOptOut) throw new WhatsAppUnhandledAccessError();
    const uniqueAddresses = [...new Set(revokeAddresses)].sort();
    for (const address of uniqueAddresses) {
      await lockWhatsAppAddress(tx, address);
      await authorize(tx, principal, clock);
      const changed = await revokeWhatsAppAddressConsent(tx, address, "WHATSAPP_OWNER_REVIEW_OPT_OUT", new Date());
      // Without a known record, do not attest that an ambiguous STOP has been
      // resolved. The error rolls back the marker and keeps the global block.
      if (changed === 0) throw new WhatsAppUnhandledAccessError();
    }
    await authorize(tx, principal, clock);
    await tx.auditEvent.create({ data: {
      actorId: principal.actorStaffUserId, action: "WHATSAPP_UNHANDLED_REVIEWED", ...where,
      metadata: { consentAndIdentityReviewed: true, redactedFragmentsReviewed: hasRedactedFragments, revokedAddressCount: uniqueAddresses.length },
    } });
    await authorize(tx, principal, clock);
    return { hash, reviewed: true, replayed: false };
  }, { maxWait: 5000, timeout: 15_000 });
}
