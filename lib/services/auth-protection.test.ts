import { describe, expect, it, vi } from "vitest";
import { matchTotpCounter, totpCodeAt } from "./auth-crypto";
import {
  clearAuthAttemptBucket,
  consumeTotpCounter,
  isAuthAttemptBlocked,
  recordFailedAuthAttempt,
} from "./auth-protection";
import type { PrismaClient } from "@/generated/prisma/client";

describe("TOTP moving-counter matching", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("returns the exact matched counter for current and adjacent windows", () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const seconds = now.getTime() / 1000;
    expect(matchTotpCounter(secret, totpCodeAt(secret, seconds), now)).toBe(Math.floor(seconds / 30));
    expect(matchTotpCounter(secret, totpCodeAt(secret, seconds - 30), now)).toBe(Math.floor(seconds / 30) - 1);
    expect(matchTotpCounter(secret, "000000", now)).toBeNull();
  });
});

describe("atomic authentication protection service contracts", () => {
  const now = new Date("2026-11-28T12:00:00.000Z");
  const pepper = "test-only-pepper-with-at-least-32-bytes";

  it("consumes a TOTP counter with a single conditional update", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { staffMfaCredential: { updateMany } } as unknown as PrismaClient;
    await expect(consumeTotpCounter(db, { staffUserId: "staff-1", counter: 59, now })).resolves.toBe(true);
    const args = updateMany.mock.calls[0][0];
    expect(args.where.staffUserId).toBe("staff-1");
    expect(args.where.OR).toHaveLength(2);
    expect(args.data.lastAcceptedTotpStep).toBe(59);
  });

  it("rejects a replay when the compare-and-set updates no rows", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const db = { staffMfaCredential: { updateMany } } as unknown as PrismaClient;
    await expect(consumeTotpCounter(db, { staffUserId: "staff-1", counter: 59, now })).resolves.toBe(false);
  });

  it("rejects invalid moving counters without touching persistence", async () => {
    const updateMany = vi.fn();
    const db = { staffMfaCredential: { updateMany } } as unknown as PrismaClient;
    await expect(consumeTotpCounter(db, { staffUserId: "staff-1", counter: -1, now })).resolves.toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("uses a database atomic upsert and keyed identity digest for failed attempts", async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ attempts: 5, lockedUntil: new Date(now.getTime() + 900_000) }]);
    const db = { $queryRaw: queryRaw } as unknown as PrismaClient;
    const result = await recordFailedAuthAttempt(db, {
      scope: "account", identifier: " USER@EXAMPLE.COM ", pepper, now,
    });
    expect(result.blocked).toBe(true);
    expect(queryRaw).toHaveBeenCalledOnce();
    const sql = queryRaw.mock.calls[0][0];
    expect(sql.sql).toContain("ON CONFLICT");
    expect(sql.values).not.toContain("user@example.com");
  });

  it("checks and clears only the keyed bucket", async () => {
    const findUnique = vi.fn().mockResolvedValue({ lockedUntil: new Date(now.getTime() + 60_000) });
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { authRateLimitBucket: { findUnique, deleteMany } } as unknown as PrismaClient;
    await expect(isAuthAttemptBlocked(db, { scope: "ip", identifier: "203.0.113.5", pepper, now })).resolves.toBe(true);
    await clearAuthAttemptBucket(db, { scope: "ip", identifier: "203.0.113.5", pepper });
    expect(findUnique).toHaveBeenCalledOnce();
    expect(deleteMany).toHaveBeenCalledOnce();
    expect(findUnique.mock.calls[0][0].where.keyHash).toBe(deleteMany.mock.calls[0][0].where.keyHash);
  });
});
