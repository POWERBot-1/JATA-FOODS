import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { recordFailedAuthAttempt, clearAuthAttemptBucket, consumeTotpCounter } from "./auth-protection";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();
const pepper = "integration-only-pepper-with-at-least-32-bytes";
const fixedNow = new Date("2026-11-28T12:00:00.000Z");

describe.skipIf(!enabled)("PostgreSQL authentication protection", () => {
  let staffUserId = "";
  const accountIdentity = `auth-it-${Date.now()}@example.invalid`;
  const ipIdentity = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;

  beforeAll(async () => {
    const staff = await db.staffUser.create({
      data: {
        email: `auth-it-${Date.now()}@example.invalid`,
        displayName: "JATA FOODS Auth Integration",
        role: "SECURITY",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: {
          create: {
            encryptedSecret: "integration-placeholder-only",
            encryptionKeyVersion: "integration-only",
            verifiedAt: fixedNow,
            enabledAt: fixedNow,
          },
        },
      },
      select: { id: true },
    });
    staffUserId = staff.id;
  });

  afterAll(async () => {
    if (staffUserId) await db.staffUser.delete({ where: { id: staffUserId } });
    await clearAuthAttemptBucket(db, { scope: "account", identifier: accountIdentity, pepper });
    await clearAuthAttemptBucket(db, { scope: "ip", identifier: ipIdentity, pepper });
    await db.$disconnect();
  });

  it("allows only one concurrent consumer of a TOTP moving counter", async () => {
    const counter = 987654;
    const results = await Promise.all(
      Array.from({ length: 12 }, () => consumeTotpCounter(db, { staffUserId, counter, now: fixedNow })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const credential = await db.staffMfaCredential.findUnique({
      where: { staffUserId },
      select: { lastAcceptedTotpStep: true },
    });
    expect(credential?.lastAcceptedTotpStep).toBe(counter);
  });

  it("locks an identity on the fifth failed attempt and clears it after the lock window expires", async () => {
    const results = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      results.push(await recordFailedAuthAttempt(db, {
        scope: "account", identifier: accountIdentity, pepper, now: fixedNow,
      }));
    }
    expect(results.slice(0, 4).every((result) => !result.blocked)).toBe(true);
    expect(results[4].blocked).toBe(true);
    expect(results[4].attempts).toBe(5);

    const afterLock = await recordFailedAuthAttempt(db, {
      scope: "account", identifier: accountIdentity, pepper,
      now: new Date(fixedNow.getTime() + 16 * 60_000),
    });
    expect(afterLock.blocked).toBe(false);
    expect(afterLock.attempts).toBe(1);
  });

  it("serializes concurrent rate-limit increments without losing attempts", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => recordFailedAuthAttempt(db, {
        scope: "ip", identifier: ipIdentity, pepper, now: fixedNow,
      })),
    );
    expect(results.some((result) => result.blocked)).toBe(true);
    const bucket = await db.authRateLimitBucket.findUnique({
      where: {
        keyHash: (await import("node:crypto")).createHmac("sha256", pepper)
          .update(`ip: ${ipIdentity.toLowerCase()}`, "utf8").digest("hex"),
      },
    });
    expect(bucket?.attempts).toBe(12);
    expect(bucket?.lockedUntil?.getTime()).toBe(fixedNow.getTime() + 15 * 60_000);
  });
});
