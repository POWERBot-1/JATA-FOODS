import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { verifyPassword } from "./auth-crypto";
import { bootstrapInitialOwner, OwnerBootstrapRejectedError } from "./owner-bootstrap";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();
const configuredToken = "integration-owner-bootstrap-token-with-32-bytes-minimum";
const email = `owner-bootstrap-${Date.now()}@example.invalid`;
const now = new Date("2026-11-28T12:00:00.000Z");

describe.skipIf(!enabled)("PostgreSQL initial owner bootstrap", () => {
  beforeAll(async () => {
    await db.ownerBootstrapState.deleteMany({ where: { id: "initial-owner" } });
    await db.staffUser.deleteMany({ where: { email } });
  });

  afterAll(async () => {
    await db.ownerBootstrapState.deleteMany({ where: { id: "initial-owner" } });
    await db.staffUser.deleteMany({ where: { email } });
    await db.$disconnect();
  });

  it("rejects an invalid bootstrap token without creating an account", async () => {
    await expect(bootstrapInitialOwner(db, {
      bootstrapToken: "wrong-token",
      configuredBootstrapToken: configuredToken,
      email,
      displayName: "JATA Foods Owner",
      password: "correct-horse-battery-staple",
      now,
    })).rejects.toBeInstanceOf(OwnerBootstrapRejectedError);
    await expect(db.staffUser.findUnique({ where: { email } })).resolves.toBeNull();
  });

  it("allows only one concurrent bootstrap and creates a pending OWNER with a one-way password hash", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 2 }, () => bootstrapInitialOwner(db, {
        bootstrapToken: configuredToken,
        configuredBootstrapToken: configuredToken,
        email,
        displayName: "JATA Foods Owner",
        password: "correct-horse-battery-staple",
        now,
      })),
    );
    const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
    const losers = attempts.filter((attempt) => attempt.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (winners[0].status !== "fulfilled") throw new Error("Expected one bootstrap winner");
    expect(losers[0].status).toBe("rejected");
    if (losers[0].status === "rejected") {
      expect(losers[0].reason).toBeInstanceOf(OwnerBootstrapRejectedError);
    }

    const result = winners[0].value;
    expect(result.email).toBe(email);
    expect(result.status).toBe("PENDING");
    const staff = await db.staffUser.findUnique({
      where: { id: result.staffUserId },
      select: { role: true, status: true, mfaEnforced: true, passwordHash: true },
    });
    expect(staff?.role).toBe("OWNER");
    expect(staff?.status).toBe("PENDING");
    expect(staff?.mfaEnforced).toBe(true);
    expect(staff?.passwordHash).not.toContain("correct-horse-battery-staple");
    await expect(verifyPassword("correct-horse-battery-staple", staff!.passwordHash!)).resolves.toBe(true);
    await expect(db.ownerBootstrapState.findUnique({ where: { id: "initial-owner" } }))
      .resolves.toMatchObject({ ownerUserId: result.staffUserId });
    await expect(db.auditEvent.findFirst({
      where: { entityId: result.staffUserId, action: "INITIAL_OWNER_BOOTSTRAPPED" },
    })).resolves.not.toBeNull();
  });

  it("refuses every subsequent bootstrap attempt", async () => {
    await expect(bootstrapInitialOwner(db, {
      bootstrapToken: configuredToken,
      configuredBootstrapToken: configuredToken,
      email: `second-${email}`,
      displayName: "Second Owner",
      password: "another-correct-horse-battery",
      now,
    })).rejects.toBeInstanceOf(OwnerBootstrapRejectedError);
  });
});
