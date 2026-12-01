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
  input: { eventId: string; actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date },
): Promise<{ eventId: string; replayedAt: Date }> {
  if (!input.eventId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !isRecentMfaVerification(input.mfaVerifiedAt, new Date())) {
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
    const authorizedAt = new Date();
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= authorizedAt || !isRecentMfaVerification(input.mfaVerifiedAt, authorizedAt) ||
        session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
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

    // Keep the approved receipt stable and wait for the exact dead-letter row
    // before using a fresh authorization time. Concurrent changes can cause a
    // serializable abort, which is a refusal rather than an unsafe replay.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "WhatsAppWebhookReceipt" WHERE "payloadHash" = ${event.aggregateId} FOR SHARE`);
    const receipt = await tx.whatsAppWebhookReceipt.findUnique({ where: { payloadHash: event.aggregateId }, select: { payload: true } });
    if (!receipt || !isExpectedWhatsAppWebhookPhone(receipt.payload, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID)) {
      throw new DeadLetterReplayRejectedError();
    }
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "OutboxEvent" WHERE "id" = ${event.id} FOR UPDATE`);
    const replayedAt = new Date();
    if (session.expiresAt <= replayedAt || !isRecentMfaVerification(input.mfaVerifiedAt, replayedAt)) {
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
        availableAt: replayedAt,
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
        createdAt: replayedAt,
      },
    });
    // Expiry during a slow update/audit must roll the entire replay back.
    const completedAt = new Date();
    if (session.expiresAt <= completedAt || !isRecentMfaVerification(input.mfaVerifiedAt, completedAt)) {
      throw new DeadLetterReplayRejectedError();
    }
    return { eventId: event.id, replayedAt };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 15_000 });
}
