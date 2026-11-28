import { createHash, createHmac } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = new PrismaClient();
const secret = "meta-webhook-integration-secret-at-least-32-bytes";
const phoneNumberId = "123456789012345";
const rawBody = Buffer.from(JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{
    id: "waba-integration-test",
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
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: "wamid.integration-inbox-1" } });
    await db.whatsAppDeliveryStatusEvent.deleteMany({ where: { providerMessageId: "wamid.integration-out-1" } });
    await db.outboxEvent.deleteMany({ where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: payloadHash } });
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
    })).rejects.toThrow("INVALID_SIGNATURE");

    await expect(ingestVerifiedWhatsAppWebhook(db, {
      rawBody,
      signatureHeader: signature,
      appSecret: secret,
      businessPhoneE164: "+254724317010",
      phoneNumberId: "987654321098765",
    })).rejects.toThrow("PHONE_MISMATCH");
  });

  it("persists the verified webhook and outbox event once, acknowledging duplicate delivery", async () => {
    const input = {
      rawBody,
      signatureHeader: signature,
      appSecret: secret,
      businessPhoneE164: "+254724317010",
      phoneNumberId,
    };
    await expect(ingestVerifiedWhatsAppWebhook(db, input)).resolves.toBe("accepted");
    await expect(ingestVerifiedWhatsAppWebhook(db, input)).resolves.toBe("duplicate");
    expect(await db.whatsAppWebhookReceipt.count({ where: { payloadHash } })).toBe(1);
    expect(await db.outboxEvent.count({
      where: { aggregateType: "WHATSAPP_WEBHOOK", aggregateId: payloadHash },
    })).toBe(1);
    expect(await db.whatsAppInboundMessage.count({
      where: { providerMessageId: "wamid.integration-inbox-1" },
    })).toBe(1);
    expect(await db.whatsAppDeliveryStatusEvent.count({
      where: { providerMessageId: "wamid.integration-out-1", state: "delivered" },
    })).toBe(1);
  });
});
