import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import {
  persistBuyerQuote,

} from "./persist-buyer-quote";
import { BuyerIdentityUnavailableError } from "./buyer-identity";

const db = createDbClient();

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";

describe.skipIf(!enabled)("PostgreSQL buyer quote persistence", () => {
  let categoryId = "";
  let buyerId = "";
  let productId = "";

  beforeAll(async () => {
    const category = await db.productCategory.create({
      data: { name: `Integration ${Date.now()}`, slug: `integration-${Date.now()}` },
      select: { id: true },
    });
    categoryId = category.id;

    const buyer = await db.buyer.create({
      data: {
        legalName: "JATA FOODS Integration Buyer",
        businessType: "HOSPITALITY",
        status: "ACTIVE",
      },
      select: { id: true },
    });
    buyerId = buyer.id;

    const product = await db.product.create({
      data: {
        categoryId,
        sku: `JATA-IT-${Date.now()}`,
        name: "Integration whole chicken",
        baseUnit: "kg",
        storageType: "CHILLED",
        status: "ACTIVE",
        prices: {
          create: {
            unitPrice: "650.00",
            currency: "KES",
            minimumQty: "1.000",
            validFrom: new Date("2026-01-01T00:00:00.000Z"),
            isActive: true,
          },
        },
      },
      select: { id: true },
    });
    productId = product.id;
  });

  afterAll(async () => {
    if (buyerId) {
      const quotes = await db.quote.findMany({ where: { buyerId }, select: { id: true } });
      const quoteIds = quotes.map((quote) => quote.id);
      if (quoteIds.length) {
        await db.auditEvent.deleteMany({ where: { entityType: "Quote", entityId: { in: quoteIds } } });
        await db.quote.deleteMany({ where: { id: { in: quoteIds } } });
      }
      await db.idempotencyRecord.deleteMany({ where: { scope: `buyer-quote:${buyerId}` } });
    }
    if (productId) {
      await db.productPrice.deleteMany({ where: { productId } });
      await db.product.delete({ where: { id: productId } });
    }
    if (buyerId) await db.buyer.delete({ where: { id: buyerId } });
    if (categoryId) await db.productCategory.delete({ where: { id: categoryId } });
    await db.$disconnect();
  });

  it("denies forged buyer IDs, concurrent duplicates and replay without writes", async () => {
    const idempotencyKey = `denied-${Date.now()}`, quoteNumber = `Q-DENIED-${Date.now()}`;
    const input = { buyerId, requestedLines: [{ productId, quantityMilli: 2000 }], deliveryFeeMinor: 0, discountMinor: 0, quoteNumber, idempotencyKey };
    const results = await Promise.allSettled([persistBuyerQuote(db, input), persistBuyerQuote(db, input), persistBuyerQuote(db, { ...input, buyerId: "forged-buyer" })]);
    expect(results.every((r) => r.status === "rejected" && r.reason instanceof BuyerIdentityUnavailableError)).toBe(true);
    await expect(persistBuyerQuote(db, input)).rejects.toBeInstanceOf(BuyerIdentityUnavailableError);
    expect(await db.quote.count({ where: { buyerId } })).toBe(0);
    expect(await db.idempotencyRecord.count({ where: { scope: `buyer-quote:${buyerId}` } })).toBe(0);
  });
});
