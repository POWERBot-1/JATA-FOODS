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

  it("keeps the legacy sendWhatsAppTemplate helper disabled even when legacy flags are set", async () => {
    process.env.WHATSAPP_PROVIDER = "meta_cloud_api";
    process.env.ENABLE_LIVE_WHATSAPP = "true";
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

  it("rejects public example placeholders even when they match exactly", () => {
    const placeholder = "REPLACE_WITH_UNIQUE_RANDOM_SECRET_MIN_32_BYTES";
    const body = Buffer.from("synthetic");
    const signature = "sha256=" + createHmac("sha256", placeholder).update(body).digest("hex");
    expect(verifyWhatsAppWebhookToken(placeholder, placeholder)).toBe(false);
    expect(verifyWhatsAppWebhookSignature(body, signature, placeholder)).toBe(false);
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

  it("rejects an unscoped or foreign messages change even when another change is valid", () => {
    const valid = { field: "messages", value: { metadata: { phone_number_id: phoneNumberId, display_phone_number: "254724317010" } } };
    const missing = { field: "messages", value: { messages: [{ id: "synthetic" }] } };
    const foreign = { field: "messages", value: { metadata: { phone_number_id: "987654321098765", display_phone_number: "254724317010" } } };
    expect(isExpectedWhatsAppWebhookPhone({ entry: [{ changes: [valid, missing] }] }, phoneNumberId)).toBe(false);
    expect(isExpectedWhatsAppWebhookPhone({ entry: [{ changes: [valid, foreign] }] }, phoneNumberId)).toBe(false);
    // A mixed callback must not be acknowledged while unsupported coexistence
    // fields or malformed entries are ignored, regardless of change order.
    for (const field of ["history", "smb_message_echoes", "smb_app_state_sync", "account_update"]) {
      const unsupported = { field, value: {} };
      expect(isExpectedWhatsAppWebhookPhone({ entry: [{ changes: [valid, unsupported] }] }, phoneNumberId)).toBe(false);
      expect(isExpectedWhatsAppWebhookPhone({ entry: [{ changes: [unsupported, valid] }] }, phoneNumberId)).toBe(false);
    }
    expect(isExpectedWhatsAppWebhookPhone({ entry: [{ changes: [valid] }, { unexpected: true }] }, phoneNumberId)).toBe(false);
  });
});

describe("environment alias compatibility", () => {
  it("resolves the app secret from either supported name, deployed name first", async () => {
    const { resolveWhatsAppAppSecret } = await import("./cloud-api");
    expect(resolveWhatsAppAppSecret({ WHATSAPP_APP_SECRET: "a".repeat(32) })).toBe("a".repeat(32));
    expect(resolveWhatsAppAppSecret({ META_APP_SECRET: "b".repeat(32) })).toBe("b".repeat(32));
    // Both set: the deployed name wins, so a half-finished rename cannot swap it.
    expect(resolveWhatsAppAppSecret({ WHATSAPP_APP_SECRET: "a".repeat(32), META_APP_SECRET: "b".repeat(32) })).toBe("a".repeat(32));
    // Neither set: empty string, which the verifier already treats as fail-closed.
    expect(resolveWhatsAppAppSecret({})).toBe("");
    expect(resolveWhatsAppAppSecret({ WHATSAPP_APP_SECRET: "  " })).toBe("");
  });

  it("resolves the verify token from either supported name", async () => {
    const { resolveWhatsAppVerifyToken } = await import("./cloud-api");
    const token = "c".repeat(40);
    expect(resolveWhatsAppVerifyToken({ WHATSAPP_VERIFY_TOKEN: token })).toBe(token);
    expect(resolveWhatsAppVerifyToken({ META_VERIFY_TOKEN: token })).toBe(token);
    expect(resolveWhatsAppVerifyToken({})).toBe("");
  });

  it("resolves the inbound phone ID with the same precedence as outbound", async () => {
    const { resolveWhatsAppPhoneNumberId } = await import("./cloud-api");
    expect(resolveWhatsAppPhoneNumberId({ META_PHONE_NUMBER_ID: "123456789012345" })).toBe("123456789012345");
    expect(resolveWhatsAppPhoneNumberId({ WHATSAPP_PHONE_NUMBER_ID: "555555555555555", META_PHONE_NUMBER_ID: "123456789012345" })).toBe("555555555555555");
    expect(resolveWhatsAppPhoneNumberId({})).toBe("");
  });

  it("keeps the alias-provided secret working end to end through the verifier", async () => {
    const { resolveWhatsAppAppSecret, verifyWhatsAppWebhookSignature } = await import("./cloud-api");
    const secret = "d".repeat(32);
    const body = Buffer.from('{"object":"whatsapp_business_account"}');
    const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    const resolved = resolveWhatsAppAppSecret({ META_APP_SECRET: secret });
    expect(verifyWhatsAppWebhookSignature(body, signature, resolved)).toBe(true);
  });
});
