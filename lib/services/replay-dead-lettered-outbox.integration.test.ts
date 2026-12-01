import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import {
  DeadLetterReplayRejectedError,
  replayDeadLetteredOutboxEvent,
} from "./replay-dead-lettered-outbox";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
let verifiedDisposable = false;
async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expected = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expected || identity.port !== 5432) throw new Error("Not the disposable replay test database");
}

describe.skipIf(!enabled)("PostgreSQL audited dead-letter replay", () => {
  const stamp = Date.now();
  const now = new Date("2026-11-28T12:00:00.000Z");
  const eventIds: string[] = [];
  const receiptHashes: string[] = [];
  let operatorId = "";
  let operatorSessionId = "";
  let unverifiedOperatorId = "";
  let unverifiedSessionId = "";
  const extraSessionIds: string[] = [];

  async function createDeadLetterEvent(eventType = "whatsapp.webhook.received") {
    const aggregateHash = createHash("sha256").update(`${stamp}-${eventIds.length}-outbox-replay`).digest("hex");
    receiptHashes.push(aggregateHash);
    await db.whatsAppWebhookReceipt.create({ data: { payloadHash: aggregateHash, payload: {
      object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
      } }] }],
    } } });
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
    await verifyDisposable(); verifiedDisposable = true;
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
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    await verifyDisposable();
    if (eventIds.length) {
      await db.auditEvent.deleteMany({
        where: { entityType: "OutboxEvent", entityId: { in: eventIds } },
      });
      await db.outboxEvent.deleteMany({ where: { id: { in: eventIds } } });

    }
    await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash: { in: receiptHashes } } });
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

  it("rejects a dead letter whose durable receipt is foreign", async () => {
    const eventId = await createDeadLetterEvent();
    const event = await db.outboxEvent.findUniqueOrThrow({ where: { id: eventId } });
    await db.whatsAppWebhookReceipt.update({ where: { payloadHash: event.aggregateId }, data: { payload: {
      object: "whatsapp_business_account", entry: [{ id: "999999999999999", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
      } }] }],
    } } });
    await expect(replayDeadLetteredOutboxEvent(db, { eventId, actorStaffUserId: operatorId, staffSessionId: operatorSessionId, mfaVerifiedAt: now, now })).rejects.toBeInstanceOf(DeadLetterReplayRejectedError);
    expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: eventId } })).deadLetteredAt).not.toBeNull();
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
