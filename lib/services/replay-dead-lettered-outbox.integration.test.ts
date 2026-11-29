import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import {
  DeadLetterReplayRejectedError,
  replayDeadLetteredOutboxEvent,
} from "./replay-dead-lettered-outbox";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";

describe.skipIf(!enabled)("PostgreSQL audited dead-letter replay", () => {
  const stamp = Date.now();
  const now = new Date("2026-11-28T12:00:00.000Z");
  const eventIds: string[] = [];
  let operatorId = "";
  let operatorSessionId = "";
  let unverifiedOperatorId = "";
  let unverifiedSessionId = "";
  const extraSessionIds: string[] = [];

  async function createDeadLetterEvent(eventType = "whatsapp.webhook.received") {
    const aggregateHash = eventIds.length.toString(16).padStart(64, "0");
    const event = await db.outboxEvent.create({
      data: {
        aggregateType: "WHATSAPP_WEBHOOK",
        aggregateId: aggregateHash,
        eventType,
        payload: { test: true },
        attempts: 8,
        availableAt: new Date(now.getTime() - 60_000),
        deadLetteredAt: new Date(now.getTime() - 30_000),
        lastError: "OUTBOX_PROCESSING_FAILED",
      },
      select: { id: true },
    });
    eventIds.push(event.id);
    return event.id;
  }

  beforeAll(async () => {
    const operator = await db.staffUser.create({
      data: {
        email: `outbox-replay-operator-${stamp}@example.invalid`,
        displayName: "Outbox Replay Operator",
        role: "OPERATIONS",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: {
          create: {
            encryptedSecret: "integration-only-encrypted-secret",
            encryptionKeyVersion: "integration-v1",
            verifiedAt: now,
            enabledAt: now,
          },
        },
      },
      select: { id: true },
    });
    operatorId = operator.id;
    const operatorSession = await db.staffSession.create({
      data: {
        staffUserId: operatorId,
        tokenHash: stamp.toString(16).padStart(64, "0"),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        lastSeenAt: now,
      },
      select: { id: true },
    });
    operatorSessionId = operatorSession.id;

    const unverified = await db.staffUser.create({
      data: {
        email: `outbox-replay-unverified-${stamp}@example.invalid`,
        displayName: "Unverified Operator",
        role: "OPERATIONS",
        status: "ACTIVE",
        mfaEnforced: true,
      },
      select: { id: true },
    });
    unverifiedOperatorId = unverified.id;
    const unverifiedSession = await db.staffSession.create({
      data: {
        staffUserId: unverifiedOperatorId,
        tokenHash: (stamp + 1).toString(16).padStart(64, "0"),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        lastSeenAt: now,
      },
      select: { id: true },
    });
    unverifiedSessionId = unverifiedSession.id;
  });

  afterAll(async () => {
    if (eventIds.length) {
      await db.auditEvent.deleteMany({
        where: { entityType: "OutboxEvent", entityId: { in: eventIds } },
      });
      await db.outboxEvent.deleteMany({ where: { id: { in: eventIds } } });
    }
    await db.staffSession.deleteMany({ where: { id: { in: [operatorSessionId, unverifiedSessionId, ...extraSessionIds].filter(Boolean) } } });
    if (operatorId || unverifiedOperatorId) {
      await db.staffUser.deleteMany({ where: { id: { in: [operatorId, unverifiedOperatorId].filter(Boolean) } } });
    }
    await db.$disconnect();
  });

  it("replays a supported dead letter once and writes an audit event", async () => {
    const eventId = await createDeadLetterEvent();
    const result = await replayDeadLetteredOutboxEvent(db, { eventId, actorStaffUserId: operatorId, staffSessionId: operatorSessionId, mfaVerifiedAt: now, now });

    expect(result).toEqual({ eventId, replayedAt: now });
    expect(await db.outboxEvent.findUnique({
      where: { id: eventId },
      select: { deadLetteredAt: true, attempts: true, availableAt: true, leaseToken: true, leaseExpiresAt: true, lastError: true },
    })).toMatchObject({
      deadLetteredAt: null,
      attempts: 0,
      availableAt: now,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: null,
    });
    expect(await db.auditEvent.findFirst({
      where: { action: "OUTBOX_EVENT_REPLAYED", entityType: "OutboxEvent", entityId: eventId },
      select: { actorId: true, metadata: true },
    })).toMatchObject({
      actorId: operatorId,
      metadata: {
        eventType: "whatsapp.webhook.received",
        aggregateType: "WHATSAPP_WEBHOOK",
      },
    });
    await expect(replayDeadLetteredOutboxEvent(db, { eventId, actorStaffUserId: operatorId, staffSessionId: operatorSessionId, mfaVerifiedAt: now, now }))
      .rejects.toBeInstanceOf(DeadLetterReplayRejectedError);
  });

  it("rejects unsupported event types without clearing the dead letter", async () => {
    const eventId = await createDeadLetterEvent("orders.created");
    await expect(replayDeadLetteredOutboxEvent(db, { eventId, actorStaffUserId: operatorId, staffSessionId: operatorSessionId, mfaVerifiedAt: now, now }))
      .rejects.toBeInstanceOf(DeadLetterReplayRejectedError);
    expect(await db.outboxEvent.findUnique({
      where: { id: eventId }, select: { deadLetteredAt: true, attempts: true },
    })).toMatchObject({ deadLetteredAt: new Date(now.getTime() - 30_000), attempts: 8 });
  });

  it("rejects a revoked staff session even when the MFA proof is recent", async () => {
    const eventId = await createDeadLetterEvent();
    const revokedSession = await db.staffSession.create({
      data: {
        staffUserId: operatorId,
        tokenHash: (stamp + 2).toString(16).padStart(64, "0"),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        revokedAt: now,
        lastSeenAt: now,
      },
      select: { id: true },
    });
    extraSessionIds.push(revokedSession.id);

    await expect(replayDeadLetteredOutboxEvent(db, {
      eventId,
      actorStaffUserId: operatorId,
      staffSessionId: revokedSession.id,
      mfaVerifiedAt: now,
      now,
    })).rejects.toBeInstanceOf(DeadLetterReplayRejectedError);
    expect(await db.outboxEvent.findUnique({
      where: { id: eventId }, select: { deadLetteredAt: true, attempts: true },
    })).toMatchObject({ deadLetteredAt: new Date(now.getTime() - 30_000), attempts: 8 });
  });

  it("rejects an operator without an enabled verified MFA credential", async () => {
    const eventId = await createDeadLetterEvent();
    await expect(replayDeadLetteredOutboxEvent(db, {
      eventId, actorStaffUserId: unverifiedOperatorId, staffSessionId: unverifiedSessionId, mfaVerifiedAt: now, now,
    })).rejects.toBeInstanceOf(DeadLetterReplayRejectedError);
    expect(await db.outboxEvent.findUnique({
      where: { id: eventId }, select: { deadLetteredAt: true, attempts: true },
    })).toMatchObject({ deadLetteredAt: new Date(now.getTime() - 30_000), attempts: 8 });
  });
});
