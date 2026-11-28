import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { claimOutboxEvents } from "./outbox-lease";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();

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
        eventType: `test.event.${index}`,
        payload: { index },
      })),
    });
    expect(created.count).toBe(10);

    const [first, second] = await Promise.all([
      claimOutboxEvents(db, { limit: 5 }),
      claimOutboxEvents(db, { limit: 5 }),
    ]);
    const ids = [...first, ...second].map((event) => event.id);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    expect(first.every((event) => event.leaseToken.length > 0)).toBe(true);
    expect(second.every((event) => event.leaseToken.length > 0)).toBe(true);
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

    const claimed = await claimOutboxEvents(db, { limit: 10, maxAttempts: 8, now });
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
