import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { consumeSupplierIntakeRateLimit } from "./supplier-intake-rate-limit";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const stamp = Date.now();
const keyHash = createHash("sha256").update(`supplier-intake-test:${stamp}`).digest("hex");
const now = new Date("2026-11-28T12:00:00.000Z");

describe.skipIf(!enabled)("PostgreSQL supplier intake rate limit", () => {
  afterAll(async () => {
    await db.publicIntakeRateLimitBucket.deleteMany({ where: { keyHash } });
    await db.$disconnect();
  });

  it("allows five submissions, blocks the sixth, and resets after the window", async () => {
    const firstFive = [];
    for (let index = 0; index < 5; index += 1) {
      firstFive.push(await consumeSupplierIntakeRateLimit(db, { keyHash, now }));
    }
    expect(firstFive.every((result) => result.allowed)).toBe(true);

    const sixth = await consumeSupplierIntakeRateLimit(db, { keyHash, now });
    expect(sixth).toMatchObject({ allowed: false, retryAfterSeconds: 900 });

    const blocked = await consumeSupplierIntakeRateLimit(db, { keyHash, now: new Date(now.getTime() + 60_000) });
    expect(blocked.allowed).toBe(false);

    const reset = await consumeSupplierIntakeRateLimit(db, { keyHash, now: new Date(now.getTime() + 15 * 60 * 1000) });
    expect(reset).toEqual({ allowed: true, retryAfterSeconds: 0 });

    const bucket = await db.publicIntakeRateLimitBucket.findUnique({
      where: { keyHash },
      select: { attempts: true, windowStartedAt: true, blockedUntil: true },
    });
    expect(bucket).toMatchObject({ attempts: 1, windowStartedAt: new Date(now.getTime() + 15 * 60 * 1000), blockedUntil: null });
  });
});
