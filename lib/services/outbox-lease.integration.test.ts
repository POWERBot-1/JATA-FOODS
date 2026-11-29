import { afterAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { claimOutboxEvents, completeOutboxEvent, failOutboxEvent } from "./outbox-lease";

const db = createDbClient();

const scope = { aggregateType: "OUTBOX_LEASE_INTEGRATION", eventType: "test.concurrent" };
const reclaimedScope = { aggregateType: "OUTBOX_LEASE_INTEGRATION", eventType: "test.reclaimed-lease" };
const finalScope = { aggregateType: "OUTBOX_LEASE_INTEGRATION", eventType: "test.final-attempt" };
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";

describe.skipIf(!enabled)("PostgreSQL outbox lease concurrency", () => {
  afterAll(async () => {
    await db.outboxEvent.deleteMany({ where: { aggregateType: "OUTBOX_LEASE_INTEGRATION" } });
    await db.$disconnect();
  });

  it("never hands the same event to concurrent claimers", async () => {
    const marker = `claim-race-${Date.now()}`;
    const created = await db.outboxEvent.createMany({
      data: Array.from({ length: 10 }, (_, index) => ({
        aggregateType: "OUTBOX_LEASE_INTEGRATION",
        aggregateId: marker,
        eventType: scope.eventType,
        payload: { index },
      })),
    });
    expect(created.count).toBe(10);

    const [first, second] = await Promise.all([
      claimOutboxEvents(db, { scope, limit: 5 }),
      claimOutboxEvents(db, { scope, limit: 5 }),
    ]);
    const ids = [...first, ...second].map((event) => event.id);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    expect(new Set([...first, ...second].map((event) => event.leaseToken)).size).toBe(10);
    expect(first.every((event) => event.leaseToken.length > 0)).toBe(true);
    expect(second.every((event) => event.leaseToken.length > 0)).toBe(true);
  });

  it("rejects a stale worker token after an expired lease is reclaimed", async () => {
    const marker = `reclaimed-lease-${Date.now()}`;
    const now = new Date();
    const event = await db.outboxEvent.create({
      data: {
        aggregateType: "OUTBOX_LEASE_INTEGRATION",
        aggregateId: marker,
        eventType: "test.reclaimed-lease",
        payload: { test: true },
        availableAt: new Date(now.getTime() - 1000),
        attempts: 1,
        leaseToken: "old-worker-token",
        leaseExpiresAt: new Date(now.getTime() - 1000),
      },
      select: { id: true },
    });

    const [reclaimed] = await claimOutboxEvents(db, { scope: reclaimedScope, limit: 1, now, maxAttempts: 8 });
    expect(reclaimed?.id).toBe(event.id);
    expect(reclaimed?.leaseToken).not.toBe("old-worker-token");
    await expect(completeOutboxEvent(db, {
      id: event.id, leaseToken: "old-worker-token", scope: reclaimedScope, now,
    })).resolves.toBe(false);
    await expect(failOutboxEvent(db, {
      id: event.id, leaseToken: "old-worker-token", scope: reclaimedScope, error: "stale worker", now,
    })).resolves.toBe("lease-lost");
    await expect(completeOutboxEvent(db, {
      id: event.id, leaseToken: reclaimed.leaseToken, scope: reclaimedScope, now,
    })).resolves.toBe(true);
    expect(await db.outboxEvent.findUnique({
      where: { id: event.id }, select: { processedAt: true, attempts: true },
    })).toMatchObject({ processedAt: now, attempts: 2 });
  });

  it("never claims, completes, fails or dead-letters a different event purpose", async () => {
    const now = new Date();
    const other = await db.outboxEvent.create({ data: { aggregateType: "OUTBOX_LEASE_INTEGRATION", aggregateId: `other-${Date.now()}`,
      eventType: "test.other", payload: {}, attempts: 8, leaseToken: "other-token", leaseExpiresAt: new Date(now.getTime() - 1000) } });
    await claimOutboxEvents(db, { scope, limit: 10, now });
    expect(await db.outboxEvent.findUnique({ where: { id: other.id }, select: { deadLetteredAt: true, leaseToken: true, attempts: true } }))
      .toEqual({ deadLetteredAt: null, leaseToken: "other-token", attempts: 8 });
    await db.outboxEvent.update({ where: { id: other.id }, data: { leaseExpiresAt: new Date(now.getTime() + 60000) } });
    expect(await completeOutboxEvent(db, { id: other.id, leaseToken: "other-token", scope, now })).toBe(false);
    expect(await failOutboxEvent(db, { id: other.id, leaseToken: "other-token", scope, now, error: "x" })).toBe("lease-lost");
    expect(await db.outboxEvent.findUnique({ where: { id: other.id }, select: { processedAt: true, leaseToken: true, deadLetteredAt: true } }))
      .toEqual({ processedAt: null, leaseToken: "other-token", deadLetteredAt: null });
  });

  it("dead-letters an event whose final worker lease expired", async () => {
    const marker = `expired-final-lease-${Date.now()}`;
    const now = new Date();
    const event = await db.outboxEvent.create({
      data: {
        aggregateType: "OUTBOX_LEASE_INTEGRATION",
        aggregateId: marker,
        eventType: "test.final-attempt",
        payload: { test: true },
        attempts: 8,
        leaseToken: "worker-disappeared",
        leaseExpiresAt: new Date(now.getTime() - 1000),
      },
      select: { id: true },
    });

    const claimed = await claimOutboxEvents(db, { scope: finalScope, limit: 10, maxAttempts: 8, now });
    expect(claimed.some((item) => item.id === event.id)).toBe(false);
    expect(await db.outboxEvent.findUnique({
      where: { id: event.id },
      select: { deadLetteredAt: true, leaseToken: true, leaseExpiresAt: true, lastError: true },
    })).toMatchObject({
      deadLetteredAt: now,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: "Maximum attempts exhausted after lease expiry",
    });
  });
});
