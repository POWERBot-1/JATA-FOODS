import { randomBytes } from "node:crypto";
import { hashSessionToken } from "./staff-sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { SupplierOfferRejectedError, upsertSupplierOffer } from "./upsert-supplier-offer";
import { rankCurrentSupplierOffers } from "./rank-current-supplier-offers";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const stamp = Date.now();
const now = new Date();
const sessionToken = randomBytes(32).toString("base64url");
let staffUserId = "";
let staffSessionId = "";
let supplierId = "";
let productId = "";
let categoryId = "";
let offerId = "";

describe.skipIf(!enabled)("PostgreSQL supplier offers and sourcing eligibility", () => {
  const common = () => ({
    authorization: { sessionToken, staffUserId, sessionId: staffSessionId, staffVersion: 0 },
  });

  beforeAll(async () => {
    const staff = await db.staffUser.create({
      data: {
        email: `supplier-offer-procurement-${stamp}@example.invalid`,
        displayName: "Offer Procurement Reviewer",
        role: "PROCUREMENT",
        status: "ACTIVE",
        mfaEnforced: true,
        commerceCapabilities: ["OFFER_WRITE"],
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
        tokenHash: hashSessionToken(sessionToken),
        mfaVerifiedAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
        lastSeenAt: now,
      },
      select: { id: true },
    });
    staffSessionId = session.id;

    const category = await db.productCategory.create({
      data: { name: `Supplier test category ${stamp}`, slug: `supplier-test-${stamp}` },
      select: { id: true },
    });
    categoryId = category.id;

    const product = await db.product.create({
      data: {
        categoryId,
        sku: `SUPPLY-${stamp}`,
        name: "Fresh chilled milk",
        baseUnit: "L",
        storageType: "CHILLED",
        requiresColdChain: true,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    productId = product.id;

    const supplier = await db.supplier.create({
      data: {
        legalName: `Approved Chilled Supplier ${stamp}`,
        supplierType: "DAIRY_COOPERATIVE",
        phoneE164: `+2547${String(stamp).slice(-8)}`,
        county: "Kajiado",
        locality: "Kitengela",
        status: "APPROVED",
        acquisitionSource: "WEBSITE",
        foodSafetyVerified: true,
        foodSafetyEvidenceRef: "r2/supplier-docs/milk-cert.pdf",
        foodSafetyVerifiedAt: now,
        foodSafetyValidUntil: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
        approvedAt: now,
        approvedByStaffUserId: staffUserId,
      },
      select: { id: true },
    });
    supplierId = supplier.id;
  });

  afterAll(async () => {
    if (offerId) {
      await db.auditEvent.deleteMany({ where: { entityType: "SupplierProduct", entityId: offerId } });
      await db.supplierProduct.deleteMany({ where: { id: offerId } });
    }
    if (supplierId) await db.supplier.deleteMany({ where: { id: supplierId } });
    if (productId) await db.product.deleteMany({ where: { id: productId } });
    if (categoryId) await db.productCategory.deleteMany({ where: { id: categoryId } });
    if (staffSessionId) await db.staffSession.deleteMany({ where: { id: staffSessionId } });
    if (staffUserId) await db.staffUser.deleteMany({ where: { id: staffUserId } });
    await db.$disconnect();
  });

  it("creates and updates a supplier offer, then ranks only current verified availability", async () => {
    const input = {
      supplierId,
      productId,
      supplierSku: "MILK-1L",
      unitCostMinor: 6500,
      minimumOrderQtyMilli: 1000,
      leadTimeHours: 8,
      available: true,
      availableQuantityMilli: 5000,
      capacityQuantityMilli: 10000,
      coldChainCapable: true,
      priceValidUntil: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      ...common(),
    };
    const created = await upsertSupplierOffer(db, input);
    expect(created.created).toBe(true);
    offerId = created.offerId;

    const ranked = await rankCurrentSupplierOffers(db, {
      productId,
      requestedQuantityMilli: 2000,
      requestedCounty: "Kajiado",
      requestedLocality: "Kitengela",
      maximumLeadTimeHours: 24,
      now,
    });
    expect(ranked).toHaveLength(1);
    expect(ranked[0]).toMatchObject({
      supplierId,
      supplierCounty: "Kajiado",
      supplierLocality: "Kitengela",
      unitCostMinor: 6500,
      availableQuantity: 5,
      coldChainCapable: true,
    });

    const updated = await upsertSupplierOffer(db, { ...input, unitCostMinor: 6700, availableQuantityMilli: 4000 });
    expect(updated).toEqual({ offerId, created: false });

    await db.supplierProduct.update({
      where: { id: offerId },
      data: { lastAvailabilityConfirmedAt: new Date(now.getTime() - 25 * 60 * 60 * 1000) },
    });
    expect(await rankCurrentSupplierOffers(db, {
      productId,
      requestedQuantityMilli: 2000,
      requestedCounty: "Kajiado",
      requestedLocality: "Kitengela",
      maximumLeadTimeHours: 24,
      now,
    })).toHaveLength(0);
  });

  it("rejects offers from unapproved suppliers and cold-chain-incompatible availability", async () => {
    const pending = await db.supplier.create({
      data: {
        legalName: `Pending Supplier ${stamp}`,
        supplierType: "DAIRY_COOPERATIVE",
        phoneE164: `+2548${String(stamp).slice(-8)}`,
        county: "Kajiado",
        locality: "Kitengela",
        status: "APPLIED",
        acquisitionSource: "WEBSITE",
      },
      select: { id: true },
    });
    try {
      await expect(upsertSupplierOffer(db, {
        supplierId: pending.id,
        productId,
        unitCostMinor: 6000,
        minimumOrderQtyMilli: 1000,
        leadTimeHours: 8,
        available: true,
        availableQuantityMilli: 5000,
        coldChainCapable: true,
        priceValidUntil: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
        ...common(),
      })).rejects.toBeInstanceOf(SupplierOfferRejectedError);
    } finally {
      await db.supplier.delete({ where: { id: pending.id } });
    }

    await expect(upsertSupplierOffer(db, {
      supplierId,
      productId,
      unitCostMinor: 6000,
      minimumOrderQtyMilli: 1000,
      leadTimeHours: 8,
      available: true,
      availableQuantityMilli: 5000,
      coldChainCapable: false,
      priceValidUntil: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      ...common(),
    })).rejects.toBeInstanceOf(SupplierOfferRejectedError);
  });
});
