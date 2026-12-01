import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";

// This existing table supplies a durable address-level refusal even before a
// buyer or consent row exists. The hash is pseudonymous, not anonymous: phone
// numbers have low entropy, so these records still require restricted access.
export const WHATSAPP_OPT_OUT_SCOPE = "whatsapp.consent.address-opt-out.v1";

export function whatsAppOptOutKey(address: string): string {
  if (!/^\+[1-9]\d{7,14}$/.test(address)) throw new Error("Invalid WhatsApp opt-out address");
  return createHash("sha256").update(`${WHATSAPP_OPT_OUT_SCOPE}\0${address}`).digest("hex");
}

/** Call under the address lock. Any marker or legacy valid STOP refuses activity. */
export async function hasWhatsAppAddressOptOut(tx: Prisma.TransactionClient, address: string): Promise<boolean> {
  const key = whatsAppOptOutKey(address);
  if (await tx.idempotencyRecord.findUnique({
    where: { scope_key: { scope: WHATSAPP_OPT_OUT_SCOPE, key } }, select: { id: true },
  })) return true;
  return !!await tx.whatsAppInboundMessage.findFirst({
    where: { fromE164: address, requestsOptOut: true }, select: { id: true },
  });
}

/** All WhatsApp sends, STOP ingestion and manual opt-outs use this exact lock. */
export async function lockWhatsAppAddress(tx: Prisma.TransactionClient, address: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${address}, 0)) IS NULL`);
}

/**
 * Record an indefinite address-level refusal and revoke existing buyer records,
 * including contacts without a prior consent row. Caller must hold the address
 * lock in the same transaction. A count of zero means there was no existing
 * buyer/contact to record against; the address-level refusal still exists.
 */
export async function revokeWhatsAppAddressConsent(
  tx: Prisma.TransactionClient,
  address: string,
  source: "WHATSAPP_INBOUND_OPT_OUT" | "WHATSAPP_OWNER_REVIEW_OPT_OUT",
  capturedAt: Date,
): Promise<number> {
  const key = whatsAppOptOutKey(address);
  await tx.idempotencyRecord.upsert({
    where: { scope_key: { scope: WHATSAPP_OPT_OUT_SCOPE, key } },
    create: { scope: WHATSAPP_OPT_OUT_SCOPE, key, requestHash: key },
    update: {},
  });
  const changed = await tx.messagingConsent.updateMany({
    where: { channel: "WHATSAPP", address },
    data: { status: "REVOKED", capturedAt, source },
  });
  const contacts = await tx.buyerContact.findMany({ where: { phoneE164: address }, select: { buyerId: true } });
  const buyerIds = [...new Set(contacts.map((contact) => contact.buyerId))];
  for (const buyerId of buyerIds) {
    await tx.messagingConsent.upsert({
      where: { buyerId_channel_address: { buyerId, channel: "WHATSAPP", address } },
      update: { status: "REVOKED", capturedAt, source },
      create: { buyerId, channel: "WHATSAPP", address, status: "REVOKED", capturedAt, source },
    });
  }
  return changed.count + buyerIds.length;
}
