import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import {
  reviewSupplierApplication,
  SupplierReviewRejectedError,
} from "./review-supplier-application";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const stamp = Date.now();
const now = new Date("2026-11-28T12:00:00.000Z");
const supplierIds: string[] = [];
let staffUserId = "";
let staffSessionId = "";

describe.skipIf(!enabled)("PostgreSQL supplier qualification workflow", () => {
  async function createAppliedSupplier(suffix: string) {
    const supplier = await db.supplier.create({
      data: {
        legalName: `Supplier Qualification ${suffix}`,
        supplierType: "FARM_COOPERATIVE",
        phoneE164: `+2547${String(stamp + supplierIds.length).slice(-8)}`,
        county: "Kajiado",
        locality: "Kitengela",
        status: "APPLIED",
        acquisitionSource: "WEBSITE",
        appliedAt: now,
      },
      select: { id: true },
    });
    supplierIds.push(supplier.id);
    return supplier.id;
  }

  beforeAll(async () => {
    const staff = await db.staffUser.create({
      data: {
        email: `supplier-procurement-${stamp}@example.invalid`,
        displayName: "Supplier Procurement Reviewer",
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
      await db.auditEvent.deleteMany({
        where: { entityType: "Supplier", entityId: { in: supplierIds } },
      });
      await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    }
    if (staffSessionId) await db.staffSession.deleteMany({ where: { id: staffSessionId } });
    if (staffUserId) await db.staffUser.deleteMany({ where: { id: staffUserId } });
    await db.$disconnect();
  });

  it("requires food-safety evidence before approval and serializes concurrent approval", async () => {
    const supplierId = await createAppliedSupplier("approved");
    const common = { supplierId, actorStaffUserId: staffUserId, staffSessionId, mfaVerifiedAt: now, now };
    // Every event uses the same injected timestamp. PostgreSQL does not promise
    // an order for tied timestamps, so verify exact audit contents at each step.
    async function expectAudits(expected: string[]) {
      const events = await db.auditEvent.findMany({
        where: { entityType: "Supplier", entityId: supplierId }, select: { action: true },
      });
      expect(events.map((event) => event.action).sort()).toEqual([...expected].sort());
    }
    await expectAudits([]);
    await expect(reviewSupplierApplication(db, { ...common, action: "APPROVE" }))
      .rejects.toBeInstanceOf(SupplierReviewRejectedError);
    await expectAudits([]);

    await expect(reviewSupplierApplication(db, { ...common, action: "START_REVIEW" }))
      .resolves.toMatchObject({ status: "UNDER_REVIEW" });
    await expectAudits(["SUPPLIER_REVIEW_STARTED"]);

    await expect(reviewSupplierApplication(db, {
      ...common,
      action: "VERIFY_FOOD_SAFETY",
      evidenceRef: "r2/supplier-docs/cert-123.pdf",
      validUntil: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
    })).resolves.toMatchObject({ status: "UNDER_REVIEW" });
    await expectAudits(["SUPPLIER_REVIEW_STARTED", "SUPPLIER_FOOD_SAFETY_VERIFIED"]);

    const approvals = await Promise.allSettled([
      reviewSupplierApplication(db, { ...common, action: "APPROVE" }),
      reviewSupplierApplication(db, { ...common, action: "APPROVE" }),
    ]);
    expect(approvals.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(approvals.filter((result) => result.status === "rejected")).toHaveLength(1);
    await expectAudits(["SUPPLIER_REVIEW_STARTED", "SUPPLIER_FOOD_SAFETY_VERIFIED", "SUPPLIER_APPROVED"]);

    await expect(reviewSupplierApplication(db, {
      ...common,
      action: "SUSPEND",
      reasonCode: "FOOD_SAFETY_NON_COMPLIANT",
    })).resolves.toMatchObject({ status: "SUSPENDED" });

    expect(await db.supplier.findUnique({
      where: { id: supplierId },
      select: {
        status: true,
        foodSafetyVerified: true,
        foodSafetyEvidenceRef: true,
        approvedByStaffUserId: true,
        suspendedAt: true,
      },
    })).toMatchObject({
      status: "SUSPENDED",
      foodSafetyVerified: true,
      foodSafetyEvidenceRef: "r2/supplier-docs/cert-123.pdf",
      approvedByStaffUserId: staffUserId,
      suspendedAt: now,
    });

    await expectAudits([
      "SUPPLIER_REVIEW_STARTED",
      "SUPPLIER_FOOD_SAFETY_VERIFIED",
      "SUPPLIER_APPROVED",
      "SUPPLIER_SUSPENDED",
    ]);
  });

  it("does not allow procurement to approve even with MFA and valid safety evidence", async () => {
    const supplierId = await createAppliedSupplier("procurement-approval-denied");
    const procurement = await db.staffUser.create({
      data: {
        email: `supplier-procurement-denied-${stamp}@example.invalid`,
        displayName: "Procurement Reviewer",
        role: "PROCUREMENT",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: { create: {
          encryptedSecret: "integration-only-encrypted-secret",
          encryptionKeyVersion: "integration-v1",
          verifiedAt: now,
          enabledAt: now,
        } },
      },
      select: { id: true },
    });
    const session = await db.staffSession.create({
      data: {
        staffUserId: procurement.id,
        tokenHash: (stamp + 9).toString(16).padStart(64, "0"),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        lastSeenAt: now,
      },
      select: { id: true },
    });
    const common = { supplierId, actorStaffUserId: procurement.id, staffSessionId: session.id, mfaVerifiedAt: now, now };
    try {
      await reviewSupplierApplication(db, { ...common, action: "START_REVIEW" });
      await reviewSupplierApplication(db, {
        ...common,
        action: "VERIFY_FOOD_SAFETY",
        evidenceRef: "r2/supplier-docs/procurement-cert.pdf",
        validUntil: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
      });
      await expect(reviewSupplierApplication(db, { ...common, action: "APPROVE" }))
        .rejects.toBeInstanceOf(SupplierReviewRejectedError);
      expect(await db.supplier.findUnique({ where: { id: supplierId }, select: { status: true } }))
        .toMatchObject({ status: "UNDER_REVIEW" });
    } finally {
      await db.staffSession.deleteMany({ where: { id: session.id } });
      await db.staffUser.deleteMany({ where: { id: procurement.id } });
    }
  });

  it("rejects expired food-safety evidence and unsupported state transitions", async () => {
    const supplierId = await createAppliedSupplier("expired");
    const common = { supplierId, actorStaffUserId: staffUserId, staffSessionId, mfaVerifiedAt: now, now };
    await reviewSupplierApplication(db, { ...common, action: "START_REVIEW" });
    await expect(reviewSupplierApplication(db, {
      ...common,
      action: "VERIFY_FOOD_SAFETY",
      evidenceRef: "r2/supplier-docs/expired-cert.pdf",
      validUntil: new Date(now.getTime() - 1000),
    })).rejects.toBeInstanceOf(SupplierReviewRejectedError);
    await expect(reviewSupplierApplication(db, {
      ...common,
      action: "SUSPEND",
      reasonCode: "OTHER",
    })).rejects.toBeInstanceOf(SupplierReviewRejectedError);
    expect(await db.supplier.findUnique({
      where: { id: supplierId }, select: { status: true, foodSafetyVerified: true },
    })).toMatchObject({ status: "UNDER_REVIEW", foodSafetyVerified: false });
  });
});
