import { Prisma } from "@/generated/prisma/client";

/**
 * One read/write lock orders phone-less inbound receipts, owner reviews and
 * outbound sends. Sends take the shared lock, so unrelated addresses need not
 * serialize with each other. Ingest/review take the exclusive lock. This is not
 * a tenant boundary: this application has one configured business phone.
 */
export async function lockWhatsAppUnhandledForSend(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('WHATSAPP_UNHANDLED_INBOUND_V1', 0)) IS NULL`);
}

export async function lockWhatsAppUnhandledForWrite(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended('WHATSAPP_UNHANDLED_INBOUND_V1', 0)) IS NULL`);
}

/** An unidentifiable inbound may be an opt-out, so sending stays blocked until owner review. */
export async function hasUnreviewedWhatsAppInbound(tx: Prisma.TransactionClient): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ blocked: boolean }>>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM "AuditEvent" AS pending
      WHERE pending."action" = 'WHATSAPP_UNHANDLED_WEBHOOK'
        AND pending."entityType" = 'WhatsAppWebhookReceipt'
        AND COALESCE(pending."metadata"->>'inboundCount', '1') <> '0'
        AND NOT EXISTS (
          SELECT 1 FROM "AuditEvent" AS reviewed
          WHERE reviewed."action" = 'WHATSAPP_UNHANDLED_REVIEWED'
            AND reviewed."entityType" = 'WhatsAppWebhookReceipt'
            AND reviewed."entityId" = pending."entityId"
        )
    ) AS blocked
  `);
  // A missing or malformed DB response also fails closed.
  return rows.length !== 1 || rows[0].blocked !== false;
}
