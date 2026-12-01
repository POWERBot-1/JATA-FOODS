import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { publishBuyerQuote } from "./publish-buyer-quote";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();

describe.skipIf(!enabled)("PostgreSQL buyer quote publication", () => {
  let staffId = "";
  let buyerId = "";
  let categoryId = "";
  let productId = "";
  let quoteId = "";

  beforeAll(async () => {
    const stamp = Date.now();
    const staff = await db.staffUser.create({
      data: {
        email: `quote-publisher-${stamp}@integration.invalid`,
        displayName: "Integration Quote Publisher",
        role: "OPERATIONS",
        status: "ACTIVE",
        mfaEnforced: true,
        mfaCredential: {
          create: {
            encryptedSecret: "test-encrypted-secret",
            encryptionKeyVersion: "test-key-v1",
            verifiedAt: new Date(),
            enabledAt: new Date(),
          },
        },
      },
      select: { id: true },
    });
    staffId = staff.id;

    const buyer = await db.buyer.create({
      data: { legalName: "Quote publication integration buyer", businessType: "HOSPITALITY", status: "ACTIVE" },
      select: { id: true },
    });
    buyerId = buyer.id;

    const category = await db.productCategory.create({
      data: { name: `Quote Publish ${stamp}`, slug: `quote-publish-${stamp}` },
      select: { id: true },
    });
    categoryId = category.id;

    const product = await db.product.create({
      data: {
        categoryId,
        sku: `JATA-QPUB-${stamp}`,
        name: "Quote publication product",
        baseUnit: "kg",
        storageType: "DRY",
        status: "ACTIVE",
      },
      select: { id: true },
    });
    productId = product.id;

    const quote = await db.quote.create({
      data: {
        quoteNumber: `Q-PUB-${stamp}`,
        buyerId,
        status: "DRAFT",
        currency: "KES",
        subtotal: "100.00",
        deliveryFee: "0.00",
        discountTotal: "0.00",
        total: "100.00",
        validUntil: new Date(Date.now() + 60 * 60 * 1000),
        lines: { create: { productId, quantity: "1.000", unitPrice: "100.00", lineTotal: "100.00" } },
      },
      select: { id: true },
    });
    quoteId = quote.id;
  });

  afterAll(async () => {
    if (quoteId) {
      await db.auditEvent.deleteMany({ where: { entityType: "Quote", entityId: quoteId } });
      await db.quote.delete({ where: { id: quoteId } });
    }
    if (productId) await db.product.delete({ where: { id: productId } });
    if (categoryId) await db.productCategory.delete({ where: { id: categoryId } });
    if (buyerId) await db.buyer.delete({ where: { id: buyerId } });
    if (staffId) {
      await db.staffMfaCredential.deleteMany({ where: { staffUserId: staffId } });
      await db.staffUser.delete({ where: { id: staffId } });
    }
    await db.$disconnect();
  });

  it("publishes a draft quote and records the authorized staff action", async () => {
    const result = await publishBuyerQuote(db, { quoteId, actorStaffUserId: staffId });
    expect(result.status).toBe("SENT");
    expect(await db.quote.findUnique({ where: { id: quoteId }, select: { status: true } })).toEqual({ status: "SENT" });
    expect(await db.auditEvent.count({ where: { entityType: "Quote", entityId: quoteId, action: "BUYER_QUOTE_PUBLISHED" } })).toBe(1);
  });
});
