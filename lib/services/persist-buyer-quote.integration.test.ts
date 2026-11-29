import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  IdempotencyConflictError,
  persistBuyerQuote,
} from "./persist-buyer-quote";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();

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

  it("commits quote, lines, audit event and idempotency response atomically", async () => {
    const idempotencyKey = `commit-${Date.now()}`;
    const quoteNumber = `Q-IT-${Date.now()}`;
    const input = {
      buyerId,
      requestedLines: [{ productId, quantityMilli: 2000 }],
      deliveryFeeMinor: 5000,
      discountMinor: 0,
      quoteNumber,
      idempotencyKey,
      now: new Date("2026-11-28T10:00:00.000Z"),
    };

    const result = await persistBuyerQuote(db, input);
    expect(result.replayed).toBe(false);
    expect(result.subtotalMinor).toBe(130000);
    expect(result.totalMinor).toBe(135000);

    const persisted = await db.quote.findUnique({
      where: { id: result.quoteId },
      include: { lines: true },
    });
    expect(persisted).not.toBeNull();
    expect(persisted?.lines).toHaveLength(1);
    expect(persisted?.discountTotal.toFixed(2)).toBe("0.00");
    expect(await db.auditEvent.count({ where: { entityId: result.quoteId } })).toBe(1);
    expect(await db.idempotencyRecord.count({
      where: { scope: `buyer-quote:${buyerId}`, key: idempotencyKey },
    })).toBe(1);
  });

  it("rolls back quote, audit and idempotency records when audit persistence fails", async () => {
    const quoteNumber = `Q-ROLLBACK-${Date.now()}`;
    const idempotencyKey = `rollback-${Date.now()}`;

    await expect(persistBuyerQuote(db, {
      buyerId,
      requestedLines: [{ productId, quantityMilli: 1000 }],
      deliveryFeeMinor: 0,
      discountMinor: 0,
      quoteNumber,
      idempotencyKey,
      actorId: "non-existent-staff-user",
      now: new Date("2026-11-28T10:00:00.000Z"),
    })).rejects.toThrow();

    expect(await db.quote.count({ where: { quoteNumber } })).toBe(0);
    expect(await db.idempotencyRecord.count({
      where: { scope: `buyer-quote:${buyerId}`, key: idempotencyKey },
    })).toBe(0);
  });

  it("replays the original result for a matching key and rejects a changed request", async () => {
    const idempotencyKey = `replay-${Date.now()}`;
    const quoteNumber = `Q-REPLAY-${Date.now()}`;
    const input = {
      buyerId,
      requestedLines: [{ productId, quantityMilli: 1000 }],
      deliveryFeeMinor: 0,
      discountMinor: 0,
      quoteNumber,
      idempotencyKey,
      now: new Date("2026-11-28T10:00:00.000Z"),
    };

    const first = await persistBuyerQuote(db, input);
    const replay = await persistBuyerQuote(db, input);
    expect(replay.replayed).toBe(true);
    expect(replay.quoteId).toBe(first.quoteId);
    expect(await db.quote.count({ where: { quoteNumber } })).toBe(1);

    await expect(persistBuyerQuote(db, {
      ...input,
      requestedLines: [{ productId, quantityMilli: 2000 }],
    })).rejects.toBeInstanceOf(IdempotencyConflictError);
  });
});
