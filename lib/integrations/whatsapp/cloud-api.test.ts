import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  JATA_FOODS_WHATSAPP_NUMBER,
  normalizeWhatsAppE164,
  isExpectedWhatsAppWebhookPhone,
  verifyWhatsAppWebhookSignature,
  verifyWhatsAppWebhookToken,
} from "./cloud-api";

describe("Meta WhatsApp Cloud API security helpers", () => {
  afterEach(() => {
    delete process.env.WHATSAPP_BUSINESS_PHONE_E164;
    delete process.env.WHATSAPP_CLOUD_API_VERSION;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PROVIDER;
    delete process.env.ENABLE_LIVE_WHATSAPP;
  });

  it("normalizes the approved JATA FOODS business number", () => {
    expect(normalizeWhatsAppE164("0724317010".replace(/^0/, "+254"))).toBe(JATA_FOODS_WHATSAPP_NUMBER);
    expect(normalizeWhatsAppE164("+254 724 317 010")).toBe(JATA_FOODS_WHATSAPP_NUMBER);
    expect(() => normalizeWhatsAppE164("071234")).toThrow();
  });

  it("verifies Meta's raw-body HMAC-SHA256 signature", () => {
    const secret = "meta-app-secret-test-value-with-at-least-32-bytes";
    const body = Buffer.from('{"object":"whatsapp_business_account"}');
    const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    expect(verifyWhatsAppWebhookSignature(body, signature, secret)).toBe(true);
    expect(verifyWhatsAppWebhookSignature(body, signature, "wrong-secret-that-is-at-least-32-bytes")).toBe(false);
    expect(verifyWhatsAppWebhookSignature(body, null, secret)).toBe(false);
  });

  it("keeps live sends disabled unless both provider and explicit enable flag are set", async () => {
    process.env.WHATSAPP_PROVIDER = "meta_cloud_api";
    process.env.ENABLE_LIVE_WHATSAPP = "false";
    await expect(import("./cloud-api").then(({ sendWhatsAppTemplate }) =>
      sendWhatsAppTemplate({
        to: "+254700000000",
        templateName: "order_update",
        languageCode: "en",
      }),
    )).rejects.toThrow("Live WhatsApp sending is disabled");
  });

  it("requires a long, exact webhook verification token", () => {
    const token = "webhook-verification-token-that-is-long-enough";
    expect(verifyWhatsAppWebhookToken(token, token)).toBe(true);
    expect(verifyWhatsAppWebhookToken("wrong", token)).toBe(false);
    expect(verifyWhatsAppWebhookToken(null, token)).toBe(false);
  });
});

describe("WhatsApp webhook phone routing", () => {
  const phoneNumberId = "123456789012345";

  it("accepts message events only for the configured Meta Phone Number ID", () => {
    const payload = {
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: { metadata: { phone_number_id: phoneNumberId, display_phone_number: "254724317010" } },
        }],
      }],
    };
    expect(isExpectedWhatsAppWebhookPhone(payload, phoneNumberId)).toBe(true);
    expect(isExpectedWhatsAppWebhookPhone(payload, "987654321098765")).toBe(false);
    const wrongDisplay = {
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: {
        metadata: { phone_number_id: phoneNumberId, display_phone_number: "254700000000" },
      } }] }],
    };
    expect(isExpectedWhatsAppWebhookPhone(wrongDisplay, phoneNumberId)).toBe(false);
  });

  it("rejects malformed or unrelated webhook payloads", () => {
    expect(isExpectedWhatsAppWebhookPhone({}, phoneNumberId)).toBe(false);
    expect(isExpectedWhatsAppWebhookPhone({ entry: [] }, phoneNumberId)).toBe(false);
  });
});
