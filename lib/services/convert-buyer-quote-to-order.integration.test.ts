import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { convertAcceptedQuoteToOrder } from "./convert-buyer-quote-to-order";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();

describe.skipIf(!enabled)("PostgreSQL buyer quote-to-order conversion", () => {
  let categoryId = "";
  let buyerId = "";
  let productId = "";
  let locationId = "";
  let siteId = "";
  let quoteId = "";

  beforeAll(async () => {
    const stamp = Date.now();
    const category = await db.productCategory.create({
      data: { name: `Order Integration ${stamp}`, slug: `order-integration-${stamp}` },
      select: { id: true },
    });
    categoryId = category.id;

    const buyer = await db.buyer.create({
      data: { legalName: "JATA FOODS Order Integration", businessType: "HOSPITALITY", status: "ACTIVE" },
      select: { id: true },
    });
    buyerId = buyer.id;

    const site = await db.deliverySite.create({
      data: { buyerId, label: "Main kitchen", county: "Machakos", locality: "Mlolongo", addressText: "Integration test site" },
      select: { id: true },
    });
    siteId = site.id;

    const product = await db.product.create({
      data: {
        categoryId,
        sku: `JATA-ORDER-IT-${stamp}`,
        name: "Integration test flour",
        baseUnit: "kg",
        storageType: "DRY",
        status: "ACTIVE",
      },
      select: { id: true },
    });
    productId = product.id;

    const location = await db.inventoryLocation.create({
      data: { name: "Integration warehouse", locationType: "WAREHOUSE", county: "Machakos", isActive: true },
      select: { id: true },
    });
    locationId = location.id;

    await db.stockLot.create({
      data: {
        productId,
        locationId,
        lotCode: `LOT-${stamp}`,
        quantityReceived: "50.000",
        quantityAvailable: "50.000",
        status: "AVAILABLE",
      },
    });

    const quote = await db.quote.create({
      data: {
        quoteNumber: `Q-ORDER-IT-${stamp}`,
        buyerId,
        status: "SENT",
        currency: "KES",
        subtotal: "1300.00",
        deliveryFee: "100.00",
        discountTotal: "0.00",
        total: "1400.00",
        validUntil: new Date(Date.now() + 60 * 60 * 1000),
        lines: { create: { productId, quantity: "2.000", unitPrice: "650.00", lineTotal: "1300.00" } },
      },
      select: { id: true },
    });
    quoteId = quote.id;
  });

  afterAll(async () => {
    if (buyerId) {
      const orders = await db.customerOrder.findMany({ where: { buyerId }, select: { id: true } });
      const orderIds = orders.map((order) => order.id);
      if (orderIds.length) {
        await db.auditEvent.deleteMany({ where: { entityType: "CustomerOrder", entityId: { in: orderIds } } });
        await db.customerOrder.deleteMany({ where: { id: { in: orderIds } } });
      }
      await db.quote.deleteMany({ where: { buyerId } });
      await db.idempotencyRecord.deleteMany({ where: { scope: `buyer-order:${buyerId}` } });
      await db.deliverySite.deleteMany({ where: { buyerId } });
    }
    if (productId) {
      await db.stockMovement.deleteMany({ where: { lot: { productId } } });
      await db.stockLot.deleteMany({ where: { productId } });
      await db.product.delete({ where: { id: productId } });
    }
    if (locationId) await db.inventoryLocation.delete({ where: { id: locationId } });
    if (buyerId) await db.buyer.delete({ where: { id: buyerId } });
    if (categoryId) await db.productCategory.delete({ where: { id: categoryId } });
    await db.$disconnect();
  });

  it("converts a sent quote to a pending-approval order and replays idempotently", async () => {
    const now = new Date();
    const input = {
      buyerId,
      quoteId,
      deliverySiteId: siteId,
      orderNumber: `JFO-${Date.now()}`,
      idempotencyKey: `accept-${Date.now()}`,
      now,
    };
    const first = await convertAcceptedQuoteToOrder(db, input);
    expect(first.status).toBe("PENDING_APPROVAL");
    expect(first.total).toBe("1400");
    expect(first.fulfilment).toEqual([{ productId, mode: "JATA_STOCK" }]);
    expect(first.replayed).toBe(false);

    const replay = await convertAcceptedQuoteToOrder(db, input);
    expect(replay.replayed).toBe(true);
    expect(replay.orderId).toBe(first.orderId);
    expect(await db.customerOrder.count({ where: { buyerId, orderNumber: input.orderNumber } })).toBe(1);
    expect(await db.purchaseOrder.count({ where: { customerOrderId: first.orderId } })).toBe(0);
    expect(await db.delivery.count({ where: { orderId: first.orderId } })).toBe(0);
    expect(await db.payment.count({ where: { orderId: first.orderId } })).toBe(0);
    expect(await db.stockMovement.count({ where: { lot: { productId } } })).toBe(0);
    expect(await db.quote.findUnique({ where: { id: quoteId }, select: { status: true } })).toEqual({ status: "CONVERTED" });
  });

  it("creates exactly one order when the same acceptance is submitted concurrently", async () => {
    const stamp = Date.now();
    const quoteNumber = `Q-CONCURRENT-IT-${stamp}`;
    const quote = await db.quote.create({
      data: {
        quoteNumber,
        buyerId,
        status: "SENT",
        currency: "KES",
        subtotal: "1300.00",
        deliveryFee: "100.00",
        discountTotal: "0.00",
        total: "1400.00",
        validUntil: new Date(Date.now() + 60 * 60 * 1000),
        lines: { create: { productId, quantity: "2.000", unitPrice: "650.00", lineTotal: "1300.00" } },
      },
      select: { id: true },
    });
    const input = {
      buyerId,
      quoteId: quote.id,
      deliverySiteId: siteId,
      orderNumber: `JFO-CONCURRENT-${stamp}`,
      idempotencyKey: `accept-concurrent-${stamp}`,
      now: new Date(),
    };

    const [first, second] = await Promise.all([
      convertAcceptedQuoteToOrder(db, input),
      convertAcceptedQuoteToOrder(db, input),
    ]);

    expect(first.status).toBe("PENDING_APPROVAL");
    expect(second.status).toBe("PENDING_APPROVAL");
    expect(first.orderId).toBe(second.orderId);
    expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);
    expect(await db.customerOrder.count({ where: { buyerId, orderNumber: input.orderNumber } })).toBe(1);
    expect(await db.idempotencyRecord.count({
      where: { scope: `buyer-order:${buyerId}`, key: input.idempotencyKey },
    })).toBe(1);
    expect(await db.quote.findUnique({ where: { id: quote.id }, select: { status: true } })).toEqual({ status: "CONVERTED" });
  });
});
