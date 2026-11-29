import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";

function safeOutboxErrorCode(error: unknown): string {
  if (error instanceof Error && error.name === "UnsupportedOutboxEventError") return "UNSUPPORTED_OUTBOX_EVENT";
  if (error instanceof Error && error.name === "WhatsAppWebhookIngestError") return "WEBHOOK_INGEST_ERROR";
  return "OUTBOX_PROCESSING_FAILED";
}

export interface ClaimedOutboxEvent {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Prisma.JsonValue;
  attempts: number;
  leaseToken: string;
}

export async function claimOutboxEvents(
  db: PrismaClient,
  options: { limit?: number; leaseSeconds?: number; now?: Date; maxAttempts?: number } = {},
): Promise<ClaimedOutboxEvent[]> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
  const leaseSeconds = Math.max(15, Math.min(900, Math.floor(options.leaseSeconds ?? 60)));
  const maxAttempts = Math.max(1, Math.min(20, Math.floor(options.maxAttempts ?? 8)));
  const now = options.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000);
  const leaseToken = randomUUID();

  return db.$transaction(async (tx) => {
    // A worker can disappear after its final claim. Once that lease expires,
    // no future claim can increment attempts; explicitly dead-letter it here.
    await tx.outboxEvent.updateMany({
      where: {
        processedAt: null,
        deadLetteredAt: null,
        attempts: { gte: maxAttempts },
        leaseExpiresAt: { lte: now },
      },
      data: {
        deadLetteredAt: now,
        availableAt: now,
        lastError: "Maximum attempts exhausted after lease expiry",
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });

    return tx.$queryRaw<ClaimedOutboxEvent[]>(Prisma.sql`
    WITH candidates AS (
      SELECT "id"
      FROM "OutboxEvent"
      WHERE "processedAt" IS NULL
        AND "deadLetteredAt" IS NULL
        AND "availableAt" <= ${now}
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${now})
        AND "attempts" < ${maxAttempts}
      ORDER BY "availableAt" ASC, "createdAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    )
    UPDATE "OutboxEvent" AS event
    SET "leaseToken" = ${leaseToken},
        "leaseExpiresAt" = ${leaseExpiresAt},
        "attempts" = event."attempts" + 1
    FROM candidates
    WHERE event."id" = candidates."id"
    RETURNING event."id", event."aggregateType", event."aggregateId",
      event."eventType", event."payload", event."attempts", event."leaseToken"
  `);
  });
}

export async function completeOutboxEvent(
  db: PrismaClient,
  input: { id: string; leaseToken: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const result = await db.outboxEvent.updateMany({
    where: {
      id: input.id,
      leaseToken: input.leaseToken,
      processedAt: null,
      leaseExpiresAt: { gt: now },
    },
    data: {
      processedAt: now,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: null,
    },
  });
  return result.count === 1;
}

export async function failOutboxEvent(
  db: PrismaClient,
  input: {
    id: string;
    leaseToken: string;
    error: unknown;
    now?: Date;
    maxAttempts?: number;
    baseDelaySeconds?: number;
    maxDelaySeconds?: number;
  },
): Promise<"rescheduled" | "dead-lettered" | "lease-lost"> {
  const now = input.now ?? new Date();
  const maxAttempts = Math.max(1, Math.min(20, Math.floor(input.maxAttempts ?? 8)));
  const baseDelay = Math.max(1, Math.floor(input.baseDelaySeconds ?? 5));
  const maxDelay = Math.max(baseDelay, Math.floor(input.maxDelaySeconds ?? 3600));
  const current = await db.outboxEvent.findFirst({
    where: {
      id: input.id,
      leaseToken: input.leaseToken,
      processedAt: null,
      leaseExpiresAt: { gt: now },
    },
    select: { attempts: true },
  });
  if (!current) return "lease-lost";

  const deadLetter = current.attempts >= maxAttempts;
  const delaySeconds = Math.min(maxDelay, baseDelay * (2 ** Math.max(0, current.attempts - 1)));
  const result = await db.outboxEvent.updateMany({
    where: {
      id: input.id,
      leaseToken: input.leaseToken,
      processedAt: null,
      leaseExpiresAt: { gt: now },
    },
    data: {
      lastError: safeOutboxErrorCode(input.error),
      availableAt: deadLetter ? now : new Date(now.getTime() + delaySeconds * 1000),
      deadLetteredAt: deadLetter ? now : null,
      leaseToken: null,
      leaseExpiresAt: null,
    },
  });
  if (result.count !== 1) return "lease-lost";
  return deadLetter ? "dead-lettered" : "rescheduled";
}
