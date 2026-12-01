import { createHash, createHmac } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { WHATSAPP_OPT_OUT_SCOPE, whatsAppOptOutKey } from "./whatsapp-consent";

const db = createDbClient();

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const secret = "meta-webhook-integration-secret-at-least-32-bytes";
const phoneNumberId = "1410689095470986";
const rawBody = Buffer.from(JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{
    id: "1577507910876637",
    changes: [{
      field: "messages",
      value: {
        messaging_product: "whatsapp",
        metadata: { phone_number_id: phoneNumberId, display_phone_number: "254724317010" },
        contacts: [{ wa_id: "254700000001", profile: { name: "Inbox Integration Buyer" } }],
        messages: [{
          id: "wamid.integration-inbox-1",
          from: "254700000001",
          timestamp: "1795881600",
          type: "text",
          text: { body: "Please show me fresh tomatoes" },
        }, {
          id: "wamid.integration-optout-1",
          from: "254700000001",
          timestamp: "1795881602",
          type: "text",
          text: { body: "STOP" },
        }],
        statuses: [{
          id: "wamid.integration-out-1",
          recipient_id: "254700000001",
          timestamp: "1795881601",
          status: "delivered",
        }],
        test_nonce: Date.now(),
      },
    }],
  }],
}));
const signature = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
const payloadHash = createHash("sha256").update(rawBody).digest("hex");

describe.skipIf(!enabled)("PostgreSQL Meta WhatsApp webhook ingestion", () => {
  afterAll(async () => {
    await db.whatsAppConversation.deleteMany({ where: { senderE164: "+254700000001" } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: ["wamid.integration-inbox-1", "wamid.integration-optout-1"] } } });
    await db.messagingConsent.deleteMany({ where: { address: "+254700000001" } });
    await db.buyerContact.deleteMany({ where: { phoneE164: "+254700000001" } });
    await db.buyer.deleteMany({ where: { legalName: "WhatsApp Inbox Integration Buyer" } });
    await db.whatsAppDeliveryStatusEvent.deleteMany({ where: { providerMessageId: "wamid.integration-out-1" } });
    await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: payloadHash } });
    await db.auditEvent.deleteMany({ where: { action: "WHATSAPP_INBOUND_OPT_OUT", entityId: payloadHash } });
    await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key: whatsAppOptOutKey("+254700000001") } });
    await db.whatsAppWebhookReceipt.deleteMany({ where: { payloadHash } });
    await db.$disconnect();
  });

  it("rejects invalid signatures and events for a different Meta phone number", async () => {
    await expect(ingestVerifiedWhatsAppWebhook(db, {
      rawBody,
      signatureHeader: null,
      appSecret: secret,
      businessPhoneE164: "+254724317010",
      phoneNumberId,
      wabaId: "1577507910876637",
    })).rejects.toThrow("INVALID_SIGNATURE");

    await expect(ingestVerifiedWhatsAppWebhook(db, {
      rawBody,
      signatureHeader: signature,
      appSecret: secret,
      businessPhoneE164: "+254724317010",
      phoneNumberId: "987654321098765",
      wabaId: "1577507910876637",
    })).rejects.toThrow("PHONE_MISMATCH");
  });

  it("persists the verified webhook and outbox event once, acknowledging duplicate delivery", async () => {
    const buyer = await db.buyer.create({
      data: {
        legalName: "WhatsApp Inbox Integration Buyer",
        businessType: "INTEGRATION_TEST",
        status: "ACTIVE",
        contacts: {
          create: { name: "Inbox Test", phoneE164: "+254700000001", isActive: true },
        },
        consents: {
          create: {
            channel: "WHATSAPP",
            address: "+254700000001",
            status: "GRANTED",
            capturedAt: new Date(),
            source: "INTEGRATION_TEST",
          },
        },
      },
    });
    const input = {
      rawBody,
      signatureHeader: signature,
      appSecret: secret,
      businessPhoneE164: "+254724317010",
      phoneNumberId,
      wabaId: "1577507910876637",
    };
    await expect(ingestVerifiedWhatsAppWebhook(db, input)).resolves.toBe("accepted");
    await expect(ingestVerifiedWhatsAppWebhook(db, input)).resolves.toBe("duplicate");
    expect(await db.whatsAppWebhookReceipt.count({ where: { payloadHash } })).toBe(1);
    expect(await db.outboxEvent.count({
      where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: payloadHash },
    })).toBe(1);
    expect(await db.whatsAppInboundMessage.count({
      where: { providerMessageId: { in: ["wamid.integration-inbox-1", "wamid.integration-optout-1"] } },
    })).toBe(2);
    expect(await db.messagingConsent.findUnique({
      where: {
        buyerId_channel_address: {
          buyerId: buyer.id,
          channel: "WHATSAPP",
          address: "+254700000001",
        },
      },
    })).toMatchObject({ status: "REVOKED", source: "WHATSAPP_INBOUND_OPT_OUT" });
    expect(await db.whatsAppDeliveryStatusEvent.count({
      where: { providerMessageId: "wamid.integration-out-1", state: "delivered" },
    })).toBe(1);

    // STOP is persisted before this queued ordinary message is processed.
    await expect(processWhatsAppInboundMessage(db, {
      providerMessageId: "wamid.integration-inbox-1",
    })).resolves.toMatchObject({ outcome: "handoff", reason: "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED" });
    const conversation = await db.whatsAppConversation.findUnique({
      where: { senderE164: "+254700000001" },
      select: { state: true, basket: true },
    });
    expect(conversation).toMatchObject({ state: "HUMAN_HANDOFF", basket: [] });
    await expect(processWhatsAppInboundMessage(db, {
      providerMessageId: "wamid.integration-optout-1",
    })).resolves.toMatchObject({ outcome: "opted-out" });
  });
});
