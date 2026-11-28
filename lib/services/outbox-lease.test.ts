import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { claimOutboxEvents, completeOutboxEvent, failOutboxEvent } from "./outbox-lease";

describe("leased outbox processing", () => {
  it("claims work in a transaction using the SKIP LOCKED query", async () => {
    const claimed = [{ id: "event-1", attempts: 1, leaseToken: "lease-1" }];
    const queryRaw = vi.fn().mockResolvedValue(claimed);
    const expireFinalLeases = vi.fn().mockResolvedValue({ count: 0 });
    const db = {
      $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({
        $queryRaw: queryRaw,
        outboxEvent: { updateMany: expireFinalLeases },
      })),
    } as unknown as PrismaClient;

    await expect(claimOutboxEvents(db, { limit: 500, leaseSeconds: 2 })).resolves.toEqual(claimed);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(expireFinalLeases).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("completes only a matching, unexpired lease", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { outboxEvent: { updateMany } } as unknown as PrismaClient;
    const now = new Date("2026-11-28T12:00:00.000Z");

    await expect(completeOutboxEvent(db, { id: "event-1", leaseToken: "lease-1", now })).resolves.toBe(true);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "event-1",
        leaseToken: "lease-1",
        processedAt: null,
        leaseExpiresAt: { gt: now },
      },
    }));
  });

  it("dead-letters after the bounded attempt limit and stores only a safe error code", async () => {
    const findFirst = vi.fn().mockResolvedValue({ attempts: 8 });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { outboxEvent: { findFirst, updateMany } } as unknown as PrismaClient;
    const now = new Date("2026-11-28T12:00:00.000Z");

    await expect(failOutboxEvent(db, {
      id: "event-1",
      leaseToken: "lease-1",
      error: new Error("provider failure"),
      now,
      maxAttempts: 8,
    })).resolves.toBe("dead-lettered");
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        deadLetteredAt: now,
        availableAt: now,
        lastError: "OUTBOX_PROCESSING_FAILED",
        leaseToken: null,
        leaseExpiresAt: null,
      }),
    }));
  });

  it("does not mutate an expired or replaced lease", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const updateMany = vi.fn();
    const db = { outboxEvent: { findFirst, updateMany } } as unknown as PrismaClient;
    await expect(failOutboxEvent(db, {
      id: "event-1", leaseToken: "stale-token", error: "stale", now: new Date(),
    })).resolves.toBe("lease-lost");
    expect(updateMany).not.toHaveBeenCalled();
  });
});
