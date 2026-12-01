import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { decryptMfaSecret, totpCodeAt } from "./auth-crypto";
import {
  confirmStaffMfaEnrollment,
  MfaEnrollmentRejectedError,
  startStaffMfaEnrollment,
} from "./staff-mfa-enrollment";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();
const keyHex = "a".repeat(64);
const keyVersion = "integration-v1";
const fixedNow = new Date("2026-11-28T12:00:00.000Z");
const email = `mfa-enrollment-${Date.now()}@example.invalid`;

describe.skipIf(!enabled)("PostgreSQL staff MFA enrollment", () => {
  let staffUserId = "";

  beforeAll(async () => {
    const staff = await db.staffUser.create({
      data: {
        email,
        displayName: "MFA Enrollment Integration",
        role: "OWNER",
        status: "PENDING",
        mfaEnforced: true,
      },
      select: { id: true },
    });
    staffUserId = staff.id;
  });

  afterAll(async () => {
    if (staffUserId) await db.staffUser.delete({ where: { id: staffUserId } });
    await db.$disconnect();
  });

  it("stores only an encrypted secret and returns a provisioning URI once", async () => {
    const result = await startStaffMfaEnrollment(db, {
      staffUserId,
      encryptionKeyHex: keyHex,
      encryptionKeyVersion: keyVersion,
      now: fixedNow,
    });
    expect(result.secret).toMatch(/^[A-Z2-7]+$/);
    expect(result.otpauthUri).toContain("otpauth://totp/");
    expect(result.otpauthUri).toContain(encodeURIComponent("JATA FOODS"));
    expect(result.otpauthUri).toContain(encodeURIComponent(result.secret));

    const stored = await db.staffMfaCredential.findUnique({ where: { staffUserId } });
    expect(stored?.encryptedSecret).not.toContain(result.secret);
    expect(decryptMfaSecret(stored!.encryptedSecret, keyHex, keyVersion)).toBe(result.secret);
    expect(stored?.verifiedAt).toBeNull();
    expect(stored?.enabledAt).toBeNull();
  });

  it("rejects an incorrect code without enabling MFA", async () => {
    const result = await confirmStaffMfaEnrollment(db, {
      staffUserId,
      submittedCode: "000000",
      encryptionKeyHex: keyHex,
      encryptionKeyVersion: keyVersion,
      now: fixedNow,
    });
    expect(result).toBe(false);
    const stored = await db.staffMfaCredential.findUnique({ where: { staffUserId } });
    expect(stored?.verifiedAt).toBeNull();
    expect(stored?.enabledAt).toBeNull();
  });

  it("allows only one concurrent confirmation and leaves the staff account pending", async () => {
    const credential = await db.staffMfaCredential.findUnique({ where: { staffUserId } });
    const secret = decryptMfaSecret(credential!.encryptedSecret, keyHex, keyVersion);
    const code = totpCodeAt(secret, fixedNow.getTime() / 1000);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => confirmStaffMfaEnrollment(db, {
        staffUserId,
        submittedCode: code,
        encryptionKeyHex: keyHex,
        encryptionKeyVersion: keyVersion,
        now: fixedNow,
      })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);

    const [stored, staff, audit] = await Promise.all([
      db.staffMfaCredential.findUnique({ where: { staffUserId } }),
      db.staffUser.findUnique({ where: { id: staffUserId } }),
      db.auditEvent.findMany({
        where: { entityId: staffUserId, action: "STAFF_MFA_ENROLLMENT_VERIFIED" },
      }),
    ]);
    expect(stored?.verifiedAt).toEqual(fixedNow);
    expect(stored?.enabledAt).toEqual(fixedNow);
    expect(staff?.status).toBe("PENDING");
    expect(audit).toHaveLength(1);
  });

  it("refuses re-enrollment after the credential is verified", async () => {
    await expect(startStaffMfaEnrollment(db, {
      staffUserId,
      encryptionKeyHex: keyHex,
      encryptionKeyVersion: keyVersion,
      now: fixedNow,
    })).rejects.toBeInstanceOf(MfaEnrollmentRejectedError);
  });
});
