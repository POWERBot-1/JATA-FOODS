import { afterAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import {
  SupplierApplicationConflictError,
  SupplierApplicationValidationError,
  submitSupplierApplication,
} from "./submit-supplier-application";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const stamp = Date.now();
const now = new Date("2026-11-28T12:00:00.000Z");
const phoneE164 = `+2547${String(stamp).slice(-8)}`;
const idempotencyKey = `supplier-${stamp}-application`;
let supplierId = "";

describe.skipIf(!enabled)("PostgreSQL supplier application intake", () => {
  afterAll(async () => {
    if (supplierId) {
      await db.auditEvent.deleteMany({ where: { entityType: "Supplier", entityId: supplierId } });
      await db.supplier.deleteMany({ where: { id: supplierId } });
    }
    await db.idempotencyRecord.deleteMany({
      where: { scope: "supplier.application", key: idempotencyKey },
    });
    await db.$disconnect();
  });

  it("creates an APPLIED supplier and replays the same idempotent submission", async () => {
    const input = {
      legalName: "Kajiado Fresh Produce Cooperative",
      contactName: "Amina Njeri",
      businessDescription: "Fresh produce cooperative serving local hospitality businesses.",
      tradingName: "Kajiado Fresh",
      supplierType: "FARM_COOPERATIVE",
      productCategories: ["DAIRY", "FRESH_PRODUCE"],
      phoneE164,
      email: "intake@example.invalid",
      county: "Kajiado",
      locality: "Kitengela",
      acquisitionSource: "WEBSITE" as const,
      acquisitionRef: "website-campaign-kajiado",
      idempotencyKey,
      now,
    };

    const first = await submitSupplierApplication(db, input);
    supplierId = first.supplierId;
    expect(first).toMatchObject({ status: "APPLIED", replayed: false });

    const replay = await submitSupplierApplication(db, input);
    expect(replay).toEqual({ supplierId, status: "APPLIED", replayed: true });

    const supplier = await db.supplier.findUnique({
      where: { id: supplierId },
      select: {
        status: true,
        applicantContactName: true,
        businessDescription: true,
        productCategories: true,
        acquisitionSource: true,
        acquisitionRef: true,
        appliedAt: true,
        foodSafetyVerified: true,
        approvedAt: true,
      },
    });
    expect(supplier).toMatchObject({
      status: "APPLIED",
      applicantContactName: "Amina Njeri",
      businessDescription: "Fresh produce cooperative serving local hospitality businesses.",
      productCategories: ["DAIRY", "FRESH_PRODUCE"],
      acquisitionSource: "WEBSITE",
      acquisitionRef: "website-campaign-kajiado",
      appliedAt: now,
      foodSafetyVerified: false,
      approvedAt: null,
    });

    const audit = await db.auditEvent.findFirst({
      where: { action: "SUPPLIER_APPLICATION_SUBMITTED", entityId: supplierId },
      select: { metadata: true },
    });
    expect(audit?.metadata).toMatchObject({ acquisitionSource: "WEBSITE", county: "Kajiado", locality: "Kitengela" });
    expect(JSON.stringify(audit?.metadata)).not.toContain(phoneE164);
  });

  it("rejects idempotency-key reuse with different content and duplicate phone applications", async () => {
    const input = {
      legalName: "Kajiado Fresh Produce Cooperative",
      supplierType: "FARM_COOPERATIVE",
      productCategories: ["DAIRY", "FRESH_PRODUCE"],
      phoneE164,
      county: "Kajiado",
      locality: "Kitengela",
      acquisitionSource: "WEBSITE" as const,
      idempotencyKey,
      now,
    };
    await expect(submitSupplierApplication(db, { ...input, legalName: "Different Legal Name" }))
      .rejects.toBeInstanceOf(SupplierApplicationConflictError);
    await expect(submitSupplierApplication(db, { ...input, idempotencyKey: `supplier-${stamp}-duplicate` }))
      .rejects.toBeInstanceOf(SupplierApplicationConflictError);
  });

  it("validates contact and idempotency fields before persistence", async () => {
    await expect(submitSupplierApplication(db, {
      legalName: "Bad Phone Supplier",
      supplierType: "FARM",
      productCategories: ["FRESH_PRODUCE"],
      phoneE164: "0712345678",
      county: "Kajiado",
      locality: "Kitengela",
      acquisitionSource: "WEBSITE",
      idempotencyKey: `supplier-${stamp}-bad-phone`,
      now,
    })).rejects.toBeInstanceOf(SupplierApplicationValidationError);
  });
});
