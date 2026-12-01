import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isExpectedWhatsAppWebhookPhone, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID } from "../integrations/whatsapp/cloud-api";
import { isRecentMfaVerification } from "./staff-sessions";

export class DeadLetterReplayRejectedError extends Error {
  constructor(message = "Dead-letter event replay is not authorized or the event is not replayable") {
    super(message);
    this.name = "DeadLetterReplayRejectedError";
  }
}

/**
 * Explicit, MFA-authorized replay of a supported dead-lettered webhook event.
 * Replays are never automatic and every successful reset is audited.
 */
export async function replayDeadLetteredOutboxEvent(
  db: PrismaClient,
  input: { eventId: string; actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; now?: Date },
): Promise<{ eventId: string; replayedAt: Date }> {
  const now = input.now ?? new Date();
  if (!input.eventId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeadLetterReplayRejectedError("Valid event, staff actor and timestamp are required");
  }

  return db.$transaction(async (tx) => {
    // Order a concurrent session, account or MFA revocation with this mutation.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffSession" WHERE "id" = ${input.staffSessionId} FOR SHARE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffUser" WHERE "id" = ${input.actorStaffUserId} FOR SHARE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffMfaCredential" WHERE "staffUserId" = ${input.actorStaffUserId} FOR SHARE`);
    const session = await tx.staffSession.findUnique({
      where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new DeadLetterReplayRejectedError();
    }

    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: {
        id: true,
        status: true,
        role: true,
        mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
      },
    });
    if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
        !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt ||
        !["OWNER", "OPERATIONS"].includes(actor.role)) {
      throw new DeadLetterReplayRejectedError();
    }

    const event = await tx.outboxEvent.findUnique({
      where: { id: input.eventId },
      select: {
        id: true,
        aggregateType: true,
        aggregateId: true,
        eventType: true,
        processedAt: true,
        deadLetteredAt: true,
        leaseToken: true,
        leaseExpiresAt: true,
      },
    });
    if (!event || event.processedAt || !event.deadLetteredAt ||
        event.leaseToken || event.leaseExpiresAt ||
        event.aggregateType !== "WHATSAPP_WEBHOOK" ||
        event.eventType !== "whatsapp.webhook.received" ||
        !/^[a-f0-9]{64}$/.test(event.aggregateId)) {
      throw new DeadLetterReplayRejectedError();
    }

    const receipt = await tx.whatsAppWebhookReceipt.findUnique({ where: { payloadHash: event.aggregateId }, select: { payload: true } });
    if (!receipt || !isExpectedWhatsAppWebhookPhone(receipt.payload, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID)) {
      throw new DeadLetterReplayRejectedError();
    }

    const updated = await tx.outboxEvent.updateMany({
      where: {
        id: event.id,
        processedAt: null,
        deadLetteredAt: { not: null },
        leaseToken: null,
        leaseExpiresAt: null,
      },
      data: {
        deadLetteredAt: null,
        attempts: 0,
        availableAt: now,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
    if (updated.count !== 1) throw new DeadLetterReplayRejectedError("Event state changed; reload before replaying");

    await tx.auditEvent.create({
      data: {
        actorId: actor.id,
        action: "OUTBOX_EVENT_REPLAYED",
        entityType: "OutboxEvent",
        entityId: event.id,
        metadata: {
          eventType: event.eventType,
          aggregateType: event.aggregateType,
          aggregateHash: event.aggregateId,
        },
        createdAt: now,
      },
    });

    return { eventId: event.id, replayedAt: now };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
