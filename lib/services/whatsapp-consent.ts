import { Prisma } from "@/generated/prisma/client";

/** All WhatsApp sends, STOP ingestion and manual opt-outs use this exact lock. */
export async function lockWhatsAppAddress(tx: Prisma.TransactionClient, address: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${address}, 0)) IS NULL`);
}

/**
 * Revoke existing records for an address, including contacts without a prior
 * consent row. Caller must hold the address lock in the same transaction.
 * A count of zero means there was no existing buyer/contact to record against.
 */
export async function revokeWhatsAppAddressConsent(
  tx: Prisma.TransactionClient,
  address: string,
  source: "WHATSAPP_INBOUND_OPT_OUT" | "WHATSAPP_OWNER_REVIEW_OPT_OUT",
  capturedAt: Date,
): Promise<number> {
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
