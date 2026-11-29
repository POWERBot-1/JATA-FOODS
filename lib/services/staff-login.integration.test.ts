import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { encryptMfaSecret, generateMfaSecret, hashPassword, totpCodeAt } from "./auth-crypto";
import { clearAuthAttemptBucket } from "./auth-protection";
import { resolveStaffSession } from "./staff-sessions";
import { authenticateStaffWithPasswordAndTotp } from "./staff-login";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();
const pepper = "phase-13-integration-rate-limit-pepper-minimum-32-bytes";
const keyHex = "b".repeat(64);
const keyVersion = "integration-v1";
const fixedNow = new Date("2026-11-28T12:00:00.000Z");
const password = "correct-horse-battery-staple";

describe.skipIf(!enabled)("PostgreSQL password plus TOTP staff login", () => {
  let staffUserId = "";
  let email = "";
  let clientIp = "";
  let secret = "";

  beforeEach(async () => {
    email = `staff-login-${Date.now()}-${Math.random().toString(16).slice(2)}@example.invalid`;
    clientIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    secret = generateMfaSecret();
    const passwordHash = await hashPassword(password);
    const staff = await db.staffUser.create({
      data: {
        email,
        displayName: "Staff Login Integration",
        role: "SECURITY",
        status: "ACTIVE",
        mfaEnforced: true,
        passwordHash,
        mfaCredential: {
          create: {
            encryptedSecret: encryptMfaSecret(secret, keyHex, keyVersion),
            encryptionKeyVersion: keyVersion,
            verifiedAt: fixedNow,
            enabledAt: fixedNow,
          },
        },
      },
      select: { id: true },
    });
    staffUserId = staff.id;
  });

  afterEach(async () => {
    if (staffUserId) await db.staffUser.delete({ where: { id: staffUserId } });
    await clearAuthAttemptBucket(db, { scope: "account", identifier: email, pepper });
    await clearAuthAttemptBucket(db, { scope: "ip", identifier: clientIp, pepper });
    staffUserId = "";
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("authenticates both factors, issues a hashed-token session and rejects TOTP replay", async () => {
    const code = totpCodeAt(secret, fixedNow.getTime() / 1000);
    const result = await authenticateStaffWithPasswordAndTotp(db, {
      email,
      password,
      totpCode: code,
      clientIp,
      rateLimitPepper: pepper,
      mfaEncryptionKeyHex: keyHex,
      mfaEncryptionKeyVersion: keyVersion,
      now: fixedNow,
    });
    expect(result.authenticated).toBe(true);
    if (!result.authenticated) throw new Error("Expected successful authentication");

    const resolved = await resolveStaffSession(db, result.session.token, fixedNow);
    expect(resolved?.staffUserId).toBe(staffUserId);
    const stored = await db.staffSession.findUnique({
      where: { id: resolved!.id },
      select: { tokenHash: true },
    });
    expect(stored?.tokenHash).not.toBe(result.session.token);

    const replay = await authenticateStaffWithPasswordAndTotp(db, {
      email,
      password,
      totpCode: code,
      clientIp,
      rateLimitPepper: pepper,
      mfaEncryptionKeyHex: keyHex,
      mfaEncryptionKeyVersion: keyVersion,
      now: fixedNow,
    });
    expect(replay).toEqual({ authenticated: false });
  });

  it("returns the same failure shape for an incorrect password", async () => {
    const result = await authenticateStaffWithPasswordAndTotp(db, {
      email,
      password: "incorrect-password-value",
      totpCode: "000000",
      clientIp,
      rateLimitPepper: pepper,
      mfaEncryptionKeyHex: keyHex,
      mfaEncryptionKeyVersion: keyVersion,
      now: fixedNow,
    });
    expect(result).toEqual({ authenticated: false });
  });

  it("fails closed for pending staff even when the password and TOTP are correct", async () => {
    await db.staffUser.update({ where: { id: staffUserId }, data: { status: "PENDING" } });
    const result = await authenticateStaffWithPasswordAndTotp(db, {
      email,
      password,
      totpCode: totpCodeAt(secret, fixedNow.getTime() / 1000),
      clientIp,
      rateLimitPepper: pepper,
      mfaEncryptionKeyHex: keyHex,
      mfaEncryptionKeyVersion: keyVersion,
      now: fixedNow,
    });
    expect(result).toEqual({ authenticated: false });
  });
});
