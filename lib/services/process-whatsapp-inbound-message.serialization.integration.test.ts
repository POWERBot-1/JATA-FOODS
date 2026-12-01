import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";
import { WHATSAPP_OPT_OUT_SCOPE, whatsAppOptOutKey } from "./whatsapp-consent";

const db = createDbClient();

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";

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

    await db.deliverySite.create({
      data: { buyerId, label: "Lifecycle kitchen", county: "Machakos", locality: "Mlolongo", addressText: "Integration test delivery site" },
      select: { id: true },
    });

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
    if (buyerId) {
      const orders = await db.customerOrder.findMany({ where: { buyerId }, select: { id: true } });
      const orderIds = orders.map((order) => order.id);
      if (orderIds.length) {
        await db.auditEvent.deleteMany({ where: { entityType: "CustomerOrder", entityId: { in: orderIds } } });
        await db.customerOrder.deleteMany({ where: { id: { in: orderIds } } });
      }
      await db.quote.deleteMany({ where: { buyerId } });
      await db.idempotencyRecord.deleteMany({ where: { scope: { in: [`buyer-quote:${buyerId}`, `buyer-order:${buyerId}`] } } });
      await db.deliverySite.deleteMany({ where: { buyerId } });
    }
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

  it("hands off both concurrent ADD messages without buyer authority", async () => {
    const results = await Promise.all(providerIds.map((providerMessageId) =>
      processWhatsAppInboundMessage(db, { providerMessageId }),
    ));

    expect(results).toHaveLength(2);
    expect(results.every((result) => result.outcome === "handoff" && result.reason === "BUYER_AUTHORITY_UNAVAILABLE")).toBe(true);

    const conversation = await db.whatsAppConversation.findUnique({
      where: { senderE164: sender },
      select: { buyerId: true, buyerContactId: true, basket: true },
    });
    expect(conversation?.buyerId).toBe(buyerId);
    expect(conversation?.buyerContactId).toBe(contactId);
    expect(conversation?.basket).toEqual([]);
    expect(await db.whatsAppInboundMessage.count({
      where: { providerMessageId: { in: providerIds }, processedAt: { not: null } },
    })).toBe(2);
  });
  it("serializes a concurrent STOP webhook against an in-flight ADD for the same sender", async () => {
    const raceSender = `+2547${String(stamp + 1).slice(-8)}`;
    const stopId = `wamid.concurrent-stop-${stamp}`;
    const addId = `wamid.concurrent-stop-add-${stamp}`;
    const buyer = await db.buyer.create({
      data: {
        legalName: `WhatsApp STOP race buyer ${stamp}`,
        businessType: "HOSPITALITY",
        status: "ACTIVE",
        contacts: { create: { name: "STOP race buyer", phoneE164: raceSender, isApprover: true, isActive: true } },
        consents: { create: {
          channel: "WHATSAPP", address: raceSender, status: "GRANTED",
          capturedAt: new Date(), source: "INTEGRATION_TEST",
        } },
      },
      select: { id: true },
    });
    const stopPayload = Buffer.from(JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{
        id: "1577507910876637",
        changes: [{
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" },
            contacts: [{ wa_id: raceSender.replace("+", ""), profile: { name: "STOP race buyer" } }],
            messages: [{
              id: stopId,
              from: raceSender.replace("+", ""),
              timestamp: String(Math.floor(Date.now() / 1000)),
              type: "text",
              text: { body: "STOP" },
            }],
          },
        }],
      }],
    }));
    const appSecret = "meta-webhook-integration-secret-at-least-32-bytes";
    const signature = "sha256=" + createHmac("sha256", appSecret).update(stopPayload).digest("hex");
    const payloadHash = createHash("sha256").update(stopPayload).digest("hex");

    try {
      await db.whatsAppInboundMessage.create({
        data: {
          providerMessageId: addId,
          fromE164: raceSender,
          kind: "text",
          text: `ADD WASER-${stamp} 1`,
          providerTimestamp: new Date(),
        },
      });

      const [processingResult, ingestResult] = await Promise.all([
        processWhatsAppInboundMessage(db, { providerMessageId: addId }),
        ingestVerifiedWhatsAppWebhook(db, {
          rawBody: stopPayload,
          signatureHeader: signature,
          appSecret,
          businessPhoneE164: "+254724317010",
          phoneNumberId: "1410689095470986",
          wabaId: "1577507910876637",
        }),
      ]);

      expect(["processed", "handoff"]).toContain(processingResult.outcome);
      expect(ingestResult).toBe("accepted");
      expect(await db.messagingConsent.findMany({
        where: { channel: "WHATSAPP", address: raceSender },
        select: { status: true },
      })).toEqual([expect.objectContaining({ status: "REVOKED" })]);
      expect(await db.whatsAppInboundMessage.findUnique({
        where: { providerMessageId: addId },
        select: { processedAt: true },
      })).toMatchObject({ processedAt: expect.any(Date) });

      const conversation = await db.whatsAppConversation.findUnique({
        where: { senderE164: raceSender },
        select: { state: true, basket: true, handoffReason: true },
      });
      expect(conversation).not.toBeNull();
      expect(processingResult.outcome).toBe("handoff");
      if (processingResult.outcome === "handoff") {
        expect(["BUYER_AUTHORITY_UNAVAILABLE", "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED"]).toContain(processingResult.reason);
      }
      expect(conversation).toMatchObject({ state: "HUMAN_HANDOFF", basket: [] });
    } finally {
      await db.whatsAppConversation.deleteMany({ where: { senderE164: raceSender } });
      await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: [addId, stopId] } } });
      await db.messagingConsent.deleteMany({ where: { buyerId: buyer.id, address: raceSender } });
      await db.buyerContact.deleteMany({ where: { buyerId: buyer.id } });
      await db.buyer.delete({ where: { id: buyer.id } });
      await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: payloadHash } });
      await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_INBOUND_OPT_OUT", entityId: payloadHash } });
      await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey(raceSender) } });
      await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash } });
    }
  });


  it("rejects buyer commands even after a staff handoff reset, without quote or order side effects", async () => {
    const commands = ["CATALOG tomatoes", `ADD WASER-${stamp} 3`, "CART", "SITES", "QUOTE", "ACCEPT JQ-TEST 1"];
    const ids = commands.map((_, index) => `wamid.authority-denied-${stamp}-${index}`);
    try {
      await db.whatsAppInboundMessage.createMany({
        data: commands.map((text, index) => ({ providerMessageId: ids[index], fromE164: sender, kind: "text", text, providerTimestamp: new Date() })),
      });
      for (const id of ids) {
        await db.whatsAppConversation.update({ where: { senderE164: sender }, data: { state: "AUTOMATED", handoffReason: null } });
        await expect(processWhatsAppInboundMessage(db, { providerMessageId: id })).resolves.toEqual({ outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" });
      }
      await expect(processWhatsAppInboundMessage(db, { providerMessageId: ids[0] })).resolves.toMatchObject({ outcome: "duplicate" });
      expect(await db.quote.count({ where: { buyerId } })).toBe(0);
      expect(await db.customerOrder.count({ where: { buyerId } })).toBe(0);
      expect(await db.stockMovement.count({ where: { lot: { productId } } })).toBe(0);
      expect(await db.whatsAppConversation.findUnique({ where: { senderE164: sender }, select: { basket: true, state: true, lastResponse: true } }))
        .toEqual({ basket: [], state: "HUMAN_HANDOFF", lastResponse: null });
    } finally { await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: ids } } }); }
  });
});
