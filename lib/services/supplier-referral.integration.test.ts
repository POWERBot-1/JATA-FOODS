import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { createSupplierReferralLink, SupplierReferralLinkRejectedError } from "./create-supplier-referral-link";
import {
  SupplierApplicationConflictError,
  submitSupplierApplication,
} from "./submit-supplier-application";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const stamp = Date.now();
const now = new Date("2026-11-28T12:00:00.000Z");
let staffUserId = "";
let staffSessionId = "";
let referralCodeId = "";
const supplierIds: string[] = [];
const idempotencyKeys = [`referral-${stamp}-one`, `referral-${stamp}-two`];

describe.skipIf(!enabled)("PostgreSQL supplier referral links", () => {
  beforeAll(async () => {
    const staff = await db.staffUser.create({
      data: {
        email: `supplier-referral-owner-${stamp}@example.invalid`,
        displayName: "Supplier Referral Owner",
        role: "OWNER",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: {
          create: {
            encryptedSecret: "integration-only-encrypted-secret",
            encryptionKeyVersion: "integration-v1",
            verifiedAt: now,
            enabledAt: now,
          },
        },
      },
      select: { id: true },
    });
    staffUserId = staff.id;
    const session = await db.staffSession.create({
      data: {
        staffUserId,
        tokenHash: stamp.toString(16).padStart(64, "0"),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        lastSeenAt: now,
      },
      select: { id: true },
    });
    staffSessionId = session.id;
  });

  afterAll(async () => {
    if (supplierIds.length) {
      await db.auditEvent.deleteMany({ where: { entityType: "Supplier", entityId: { in: supplierIds } } });
      await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    }
    if (referralCodeId) {
      await db.auditEvent.deleteMany({ where: { entityType: "SupplierReferralCode", entityId: referralCodeId } });
      await db.supplierReferralCode.deleteMany({ where: { id: referralCodeId } });
    }
    await db.idempotencyRecord.deleteMany({
      where: { scope: "supplier.application", key: { in: idempotencyKeys } },
    });
    if (staffSessionId) await db.staffSession.deleteMany({ where: { id: staffSessionId } });
    if (staffUserId) await db.staffUser.deleteMany({ where: { id: staffUserId } });
    await db.$disconnect();
  });

  it("rejects a PROCUREMENT role attempting supplier referral link creation", async () => {
    const staff = await db.staffUser.create({
      data: {
        email: `supplier-referral-procurement-${stamp}@example.invalid`,
        displayName: "Procurement Referral Staff",
        role: "PROCUREMENT",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: {
          create: {
            encryptedSecret: "integration-only-encrypted-secret",
            encryptionKeyVersion: "integration-v1",
            verifiedAt: now,
            enabledAt: now,
          },
        },
      },
      select: { id: true },
    });
    const session = await db.staffSession.create({
      data: {
        staffUserId: staff.id,
        tokenHash: (stamp + 5).toString(16).padStart(64, "0"),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        lastSeenAt: now,
      },
      select: { id: true },
    });
    try {
      await expect(createSupplierReferralLink(db, {
        label: "Procurement Referral",
        maxUses: 5,
        actorStaffUserId: staff.id,
        staffSessionId: session.id,
        mfaVerifiedAt: now,
        now,
      })).rejects.toBeInstanceOf(SupplierReferralLinkRejectedError);
    } finally {
      await db.staffSession.deleteMany({ where: { id: session.id } });
      await db.staffUser.deleteMany({ where: { id: staff.id } });
    }
  });

  it("rejects referral link creation by procurement role", async () => {
    const staff = await db.staffUser.create({
      data: {
        email: `supplier-referral-procurement-${stamp}@example.invalid`,
        displayName: "Procurement Referral Staff",
        role: "PROCUREMENT",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: { create: { encryptedSecret: "integration-only-encrypted-secret", encryptionKeyVersion: "integration-v1", verifiedAt: now, enabledAt: now } },
      },
      select: { id: true },
    });
    const session = await db.staffSession.create({
      data: { staffUserId: staff.id, tokenHash: (stamp + 5).toString(16).padStart(64, "0"), mfaVerifiedAt: now, expiresAt: new Date(now.getTime() + 60 * 60 * 1000), lastSeenAt: now },
      select: { id: true },
    });
    try {
      await expect(createSupplierReferralLink(db, {
        label: "Procurement Referral", maxUses: 5, actorStaffUserId: staff.id, staffSessionId: session.id, mfaVerifiedAt: now, now,
      })).rejects.toBeInstanceOf(SupplierReferralLinkRejectedError);
    } finally {
      await db.staffSession.deleteMany({ where: { id: session.id } });
      await db.staffUser.deleteMany({ where: { id: staff.id } });
    }
  });
  it("creates a hashed referral link and consumes its use only once per application", async () => {
    const link = await createSupplierReferralLink(db, {
      label: "Kajiado Dairy Cooperative Referral",
      maxUses: 1,
      actorStaffUserId: staffUserId,
      staffSessionId,
      mfaVerifiedAt: now,
      now,
    });
    referralCodeId = link.referralCodeId;
    const tokenHash = createHash("sha256").update(link.token).digest("hex");
    const storedCode = await db.supplierReferralCode.findUnique({
      where: { id: referralCodeId },
      select: { tokenHash: true, useCount: true, maxUses: true, expiresAt: true },
    });
    expect(storedCode).toMatchObject({ tokenHash, useCount: 0, maxUses: 1 });
    expect(JSON.stringify(storedCode)).not.toContain(link.token);

    const applicationInput = {
      legalName: "Referral Dairy Cooperative",
      supplierType: "DAIRY_COOPERATIVE",
      productCategories: ["MILK", "YOGHURT"],
      phoneE164: `+2547${String(stamp).slice(-8)}`,
      county: "Kajiado",
      locality: "Kitengela",
      acquisitionSource: "REFERRAL" as const,
      acquisitionRef: referralCodeId,
      referralCodeId,
      idempotencyKey: idempotencyKeys[0],
      now,
    };
    const first = await submitSupplierApplication(db, applicationInput);
    supplierIds.push(first.supplierId);
    expect(first).toMatchObject({ status: "APPLIED", replayed: false });

    const replay = await submitSupplierApplication(db, applicationInput);
    expect(replay).toEqual({ supplierId: first.supplierId, status: "APPLIED", replayed: true });
    expect(await db.supplier.findUnique({
      where: { id: first.supplierId },
      select: { acquisitionSource: true, acquisitionRef: true, referralCodeId: true },
    })).toEqual({
      acquisitionSource: "REFERRAL",
      acquisitionRef: referralCodeId,
      referralCodeId,
    });
    expect(await db.supplierReferralCode.findUnique({
      where: { id: referralCodeId }, select: { useCount: true },
    })).toMatchObject({ useCount: 1 });

    await expect(submitSupplierApplication(db, {
      ...applicationInput,
      legalName: "Second Referral Supplier",
      phoneE164: `+2548${String(stamp).slice(-8)}`,
      idempotencyKey: idempotencyKeys[1],
    })).rejects.toBeInstanceOf(SupplierApplicationConflictError);
  });
});
