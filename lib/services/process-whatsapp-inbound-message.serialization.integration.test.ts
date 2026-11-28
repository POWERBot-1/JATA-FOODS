import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";
import { publishBuyerQuote } from "./publish-buyer-quote";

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
  let publisherId = "";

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
    await db.auditEvent.deleteMany({ where: { actorId: publisherId } });
    if (publisherId) {
      await db.staffMfaCredential.deleteMany({ where: { staffUserId: publisherId } });
      await db.staffUser.delete({ where: { id: publisherId } });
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
        id: "waba-stop-race-test",
        changes: [{
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: "123456789012345", display_phone_number: "254724317010" },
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
          phoneNumberId: "123456789012345",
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
      if (processingResult.outcome === "processed") {
        // ADD acquired the sender lock first; STOP then revoked consent.
        expect(conversation?.state).toBe("AUTOMATED");
        expect(conversation?.basket).toEqual([
          expect.objectContaining({ productId, sku: `WASER-${stamp}`, quantityMilli: 1000 }),
        ]);
      } else {
        // STOP acquired the sender lock first; ADD observed revoked consent.
        expect(processingResult).toMatchObject({
          outcome: "handoff",
          reason: "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED",
        });
        expect(conversation).toMatchObject({ state: "HUMAN_HANDOFF", basket: [] });
      }
    } finally {
      await db.whatsAppConversation.deleteMany({ where: { senderE164: raceSender } });
      await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: [addId, stopId] } } });
      await db.messagingConsent.deleteMany({ where: { buyerId: buyer.id, address: raceSender } });
      await db.buyerContact.deleteMany({ where: { buyerId: buyer.id } });
      await db.buyer.delete({ where: { id: buyer.id } });
      await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: payloadHash } });
      await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash } });
    }
  });


  it("completes catalogue-to-approved-quote-to-explicit-order lifecycle without fulfilment side effects", async () => {
    const lifecycleIds = ["catalogue", "add", "cart", "quote", "accept", "accept-replay"].map((part) => `wamid.lifecycle-${part}-${stamp}`);
    await db.whatsAppConversation.update({
      where: { senderE164: sender },
      data: { basket: [], state: "AUTOMATED", handoffReason: null, lastAppliedInboundMessageId: null },
    });
    const commands = ["CATALOG tomatoes", `ADD WASER-${stamp} 3`, "CART", "QUOTE"];
    await db.whatsAppInboundMessage.createMany({
      data: commands.map((text, index) => ({
        providerMessageId: lifecycleIds[index],
        fromE164: sender,
        kind: "text",
        text,
        providerTimestamp: new Date(Date.now() + index + 10),
      })),
    });

    const catalogue = await processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[0] });
    expect(catalogue).toMatchObject({ outcome: "processed" });
    expect((catalogue as { response?: string }).response).toContain(`WASER-${stamp}`);

    const add = await processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[1] });
    expect(add).toMatchObject({ outcome: "processed" });

    const cart = await processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[2] });
    expect(cart).toMatchObject({ outcome: "processed" });
    expect((cart as { response?: string }).response).toContain("3");

    const quoteResult = await processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[3] });
    expect(quoteResult).toMatchObject({ outcome: "processed" });
    const quoteNumber = (quoteResult as { response?: string }).response?.match(/Quote ([A-Z0-9-]+) has been created/)?.[1];
    expect(quoteNumber).toBeTruthy();

    const conversation = await db.whatsAppConversation.findUnique({
      where: { senderE164: sender },
      select: { handoffReason: true, state: true },
    });
    expect(conversation?.state).toBe("HUMAN_HANDOFF");
    const quoteId = conversation?.handoffReason?.split(":").at(-1);
    expect(quoteId).toBeTruthy();
    expect(await db.quote.findUnique({ where: { id: quoteId! }, select: { status: true } })).toEqual({ status: "DRAFT" });

    const publisher = await db.staffUser.create({
      data: {
        email: `whatsapp-lifecycle-publisher-${stamp}@integration.invalid`,
        displayName: "WhatsApp Lifecycle Publisher",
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
    publisherId = publisher.id;

    await publishBuyerQuote(db, { quoteId: quoteId!, actorStaffUserId: publisherId });
    expect(await db.quote.findUnique({ where: { id: quoteId! }, select: { status: true } })).toEqual({ status: "SENT" });
    expect(await db.whatsAppConversation.findUnique({
      where: { senderE164: sender }, select: { state: true, handoffReason: true },
    })).toEqual({ state: "AUTOMATED", handoffReason: null });

    await db.whatsAppInboundMessage.createMany({
      data: [4, 5].map((index) => ({
        providerMessageId: lifecycleIds[index],
        fromE164: sender,
        kind: "text",
        text: "ACCEPT " + quoteNumber + " 1",
        providerTimestamp: new Date(Date.now() + 20 + index),
      })),
    });
    const acceptResults = await Promise.all([4, 5].map((index) =>
      processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[index] }),
    ));
    expect(acceptResults.every((result) => result.outcome === "processed")).toBe(true);
    expect(acceptResults.filter((result) => result.outcome === "processed" && result.response?.includes("pending JATA operations approval"))).toHaveLength(1);
    expect(acceptResults.filter((result) => result.outcome === "processed" && result.response?.includes("Quote or delivery site could not be verified"))).toHaveLength(1);
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[4] })).resolves.toMatchObject({ outcome: "duplicate" });
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: lifecycleIds[5] })).resolves.toMatchObject({ outcome: "duplicate" });

    const order = await db.customerOrder.findFirst({
      where: { buyerId, lines: { some: { productId } } },
      select: { id: true, status: true, payments: { select: { id: true } }, purchaseOrders: { select: { id: true } }, deliveries: { select: { id: true } } },
    });
    expect(order).toMatchObject({ status: "PENDING_APPROVAL", payments: [], purchaseOrders: [], deliveries: [] });
    expect(await db.customerOrder.count({ where: { buyerId } })).toBe(1);
    expect(await db.stockMovement.count({ where: { lot: { productId } } })).toBe(0);
    expect(await db.quote.findUnique({ where: { id: quoteId! }, select: { status: true } })).toEqual({ status: "CONVERTED" });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: lifecycleIds } } });
  });

});
