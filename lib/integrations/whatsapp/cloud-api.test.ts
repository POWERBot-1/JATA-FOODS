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

describe("WhatsApp webhook account and phone routing", () => {
  const phoneNumberId = "1410689095470986";
  const wabaId = "1577507910876637";
  const valid = { field: "messages", value: { metadata: { phone_number_id: phoneNumberId, display_phone_number: "254724317010" } } };
  const root = (entry: unknown[]) => ({ object: "whatsapp_business_account", entry });
  const entry = (id: unknown, changes: unknown[]) => ({ id, changes });
  const matches = (payload: unknown, phone = phoneNumberId, waba = wabaId) => isExpectedWhatsAppWebhookPhone(payload, phone, waba);

  it("matches every entry to the WABA and every change to the phone and display number", () => {
    expect(matches(root([entry(wabaId, [valid]), entry(wabaId, [valid])]))).toBe(true);
    expect(matches(root([entry(wabaId, [valid])]), "999999999999999")).toBe(false);
    expect(matches(root([entry(wabaId, [valid])]), phoneNumberId, "999999999999999")).toBe(false);
    expect(matches(root([entry("999999999999999", [valid])]))).toBe(false);
    expect(matches(root([entry(wabaId, [valid]), entry("999999999999999", [valid])]))).toBe(false);
    expect(matches(root([entry(wabaId, [valid]), entry(undefined, [valid])]))).toBe(false);
    const foreign = { field: "messages", value: { metadata: { phone_number_id: phoneNumberId, display_phone_number: "254700000000" } } };
    expect(matches(root([entry(wabaId, [valid, foreign])]))).toBe(false);
  });

  it("rejects Meta dashboard placeholder channel identifiers and numbers", () => {
    const dashboardSample = root([entry(wabaId, [{
      field: "messages",
      value: { metadata: { phone_number_id: "123456123", display_phone_number: "16505551111" }, messages: [] },
    }])]);
    expect(matches(dashboardSample)).toBe(false);
    const exactChannel = root([entry(wabaId, [valid])]);
    expect(matches(exactChannel)).toBe(true);
  });

  it("rejects empty, malformed and mixed unsupported callbacks", () => {
    expect(matches({})).toBe(false);
    expect(matches(root([]))).toBe(false);
    expect(matches({ object: "other", entry: [entry(wabaId, [valid])] })).toBe(false);
    expect(matches(root([entry(wabaId, []), entry(wabaId, [valid])]))).toBe(false);
    expect(matches(root([entry(wabaId, [valid, { field: "messages", value: {} }])]))).toBe(false);
    for (const field of ["history", "smb_message_echoes", "smb_app_state_sync", "account_update"]) {
      const unsupported = { field, value: {} };
      expect(matches(root([entry(wabaId, [valid, unsupported])]))).toBe(false);
      expect(matches(root([entry(wabaId, [unsupported, valid])]))).toBe(false);
    }
    expect(matches(root([entry(wabaId, [valid]), { unexpected: true }]))).toBe(false);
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

  it("resolves WABA aliases in documented precedence", async () => {
    const { resolveWhatsAppWabaId } = await import("./cloud-api");
    expect(resolveWhatsAppWabaId({ META_WABA_ID: "123456" })).toBe("123456");
    expect(resolveWhatsAppWabaId({ WHATSAPP_WABA_ID: "234567" })).toBe("234567");
    expect(resolveWhatsAppWabaId({ WHATSAPP_BUSINESS_ACCOUNT_ID: "345678", META_WABA_ID: "123456" })).toBe("345678");
    expect(resolveWhatsAppWabaId({})).toBe("");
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
