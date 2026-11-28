import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();

describe.skipIf(!enabled)("PostgreSQL WhatsApp sender serialization", () => {
  const stamp = Date.now();
  const sender = `+2547${String(stamp).slice(-8)}`;
  const providerIds = [`wamid.concurrent-add-a-${stamp}`, `wamid.concurrent-add-b-${stamp}`];
  let buyerId = "";
  let contactId = "";
  let categoryId = "";
  let productId = "";
  let locationId = "";

  beforeAll(async () => {
    const buyer = await db.buyer.create({
      data: { legalName: `WhatsApp serialization buyer ${stamp}`, businessType: "HOSPITALITY", status: "ACTIVE" },
      select: { id: true },
    });
    buyerId = buyer.id;

    const contact = await db.buyerContact.create({
      data: { buyerId, name: "Serialization buyer", phoneE164: sender, isApprover: true, isActive: true },
      select: { id: true },
    });
    contactId = contact.id;

    await db.messagingConsent.create({
      data: { buyerId, channel: "WHATSAPP", address: sender, status: "GRANTED", capturedAt: new Date(), source: "INTEGRATION_TEST" },
    });

    const category = await db.productCategory.create({
      data: { name: `WhatsApp Serialization ${stamp}`, slug: `whatsapp-serialization-${stamp}` },
      select: { id: true },
    });
    categoryId = category.id;

    const product = await db.product.create({
      data: {
        categoryId,
        sku: `WASER-${stamp}`,
        name: "Serialization test tomatoes",
        baseUnit: "kg",
        storageType: "AMBIENT",
        status: "ACTIVE",
        prices: {
          create: {
            unitPrice: "120.00",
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

    const location = await db.inventoryLocation.create({
      data: { name: `Serialization warehouse ${stamp}`, locationType: "WAREHOUSE", county: "Machakos", isActive: true },
      select: { id: true },
    });
    locationId = location.id;

    await db.stockLot.create({
      data: {
        productId,
        locationId,
        lotCode: `WASER-LOT-${stamp}`,
        quantityReceived: "100.000",
        quantityAvailable: "100.000",
        status: "AVAILABLE",
      },
    });

    await db.whatsAppInboundMessage.createMany({
      data: providerIds.map((providerMessageId, index) => ({
        providerMessageId,
        fromE164: sender,
        kind: "text",
        text: `ADD WASER-${stamp} ${index + 1}`,
        providerTimestamp: new Date(Date.now() + index),
      })),
    });
  });

  afterAll(async () => {
    await db.whatsAppConversation.deleteMany({ where: { senderE164: sender } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: providerIds } } });
    await db.messagingConsent.deleteMany({ where: { buyerId, address: sender } });
    if (contactId) await db.buyerContact.delete({ where: { id: contactId } });
    if (productId) {
      await db.stockLot.deleteMany({ where: { productId } });
      await db.productPrice.deleteMany({ where: { productId } });
      await db.product.delete({ where: { id: productId } });
    }
    if (locationId) await db.inventoryLocation.delete({ where: { id: locationId } });
    if (categoryId) await db.productCategory.delete({ where: { id: categoryId } });
    if (buyerId) await db.buyer.delete({ where: { id: buyerId } });
    await db.$disconnect();
  });

  it("preserves both distinct concurrent ADD messages for one sender", async () => {
    const results = await Promise.all(providerIds.map((providerMessageId) =>
      processWhatsAppInboundMessage(db, { providerMessageId }),
    ));

    expect(results).toHaveLength(2);
    expect(results.every((result) => result.outcome === "processed")).toBe(true);

    const conversation = await db.whatsAppConversation.findUnique({
      where: { senderE164: sender },
      select: { buyerId: true, buyerContactId: true, basket: true },
    });
    expect(conversation?.buyerId).toBe(buyerId);
    expect(conversation?.buyerContactId).toBe(contactId);
    expect(conversation?.basket).toEqual([
      expect.objectContaining({ productId, sku: `WASER-${stamp}`, quantityMilli: 3000 }),
    ]);
    expect(await db.whatsAppInboundMessage.count({
      where: { providerMessageId: { in: providerIds }, processedAt: { not: null } },
    })).toBe(2);
  });
});
