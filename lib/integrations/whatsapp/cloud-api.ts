import { createHmac, timingSafeEqual } from "node:crypto";

export const JATA_FOODS_WHATSAPP_NUMBER = "+254724317010";

export interface WhatsAppTemplateComponent {
  type: "header" | "body" | "button";
  parameters: Array<Record<string, unknown>>;
  sub_type?: "quick_reply" | "url";
  index?: number;
}

export interface SendWhatsAppTemplateInput {
  to: string;
  templateName: string;
  languageCode: string;
  components?: WhatsAppTemplateComponent[];
}

interface CloudApiConfig {
  accessToken: string;
  phoneNumberId: string;
  apiVersion: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing WhatsApp Cloud API configuration: ${name}`);
  return value;
}

export function normalizeWhatsAppE164(value: string): string {
  const normalized = value.replace(/[\s()-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) {
    throw new Error("WhatsApp recipient must be a valid E.164 number");
  }
  return normalized;
}

function getCloudApiConfig(): CloudApiConfig {
  const businessNumber = normalizeWhatsAppE164(requiredEnv("WHATSAPP_BUSINESS_PHONE_E164"));
  if (businessNumber !== JATA_FOODS_WHATSAPP_NUMBER) {
    throw new Error("Configured WhatsApp business number does not match the approved JATA FOODS number");
  }
  const apiVersion = requiredEnv("WHATSAPP_CLOUD_API_VERSION");
  if (!/^v\d+\.\d+$/.test(apiVersion)) throw new Error("Invalid WhatsApp Graph API version");
  const phoneNumberId = requiredEnv("WHATSAPP_PHONE_NUMBER_ID");
  if (!/^\d{5,30}$/.test(phoneNumberId)) throw new Error("Invalid WhatsApp Phone Number ID");
  const accessToken = requiredEnv("WHATSAPP_ACCESS_TOKEN");
  if (accessToken.length < 30) throw new Error("Invalid WhatsApp access token");
  return { accessToken, phoneNumberId, apiVersion };
}

/**
 * Official Meta WhatsApp Business Platform Cloud API transport.
 * This deliberately sends approved templates only; free-form messages are
 * not exposed because they require a valid customer-service window.
 * Call only from a server-side worker after consent and business-rule checks.
 */
export async function sendWhatsAppTemplate(
  input: SendWhatsAppTemplateInput,
): Promise<{ providerMessageId: string }> {
  if (process.env.WHATSAPP_PROVIDER !== "meta_cloud_api" ||
      process.env.ENABLE_LIVE_WHATSAPP !== "true") {
    throw new Error("Live WhatsApp sending is disabled until explicitly activated");
  }
  const config = getCloudApiConfig();
  const to = normalizeWhatsAppE164(input.to);
  if (!/^[a-z0-9_]{1,512}$/.test(input.templateName)) throw new Error("Invalid WhatsApp template name");
  if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(input.languageCode)) throw new Error("Invalid WhatsApp template language");

  const response = await fetch(
    `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: to.slice(1),
        type: "template",
        template: {
          name: input.templateName,
          language: { code: input.languageCode },
          ...(input.components?.length ? { components: input.components } : {}),
        },
      }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    },
  );

  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const providerCode = result && typeof result === "object" &&
      "error" in result && result.error && typeof result.error === "object" &&
      "code" in result.error ? String(result.error.code) : "unknown";
    throw new Error(`WhatsApp Cloud API rejected the template request (HTTP ${response.status}, code ${providerCode})`);
  }
  if (!result || typeof result !== "object" || !("messages" in result) ||
      !Array.isArray(result.messages) || !result.messages[0] ||
      typeof result.messages[0] !== "object" || !("id" in result.messages[0]) ||
      typeof result.messages[0].id !== "string") {
    throw new Error("WhatsApp Cloud API returned an invalid message response");
  }
  return { providerMessageId: result.messages[0].id };
}

export function verifyWhatsAppWebhookSignature(
  rawBody: Uint8Array,
  signatureHeader: string | null,
  appSecret: string,
): boolean {
  if (!signatureHeader || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader) || appSecret.length < 32) {
    return false;
  }
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  const supplied = Buffer.from(signatureHeader.slice(7), "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function verifyWhatsAppWebhookToken(
  suppliedToken: string | null,
  expectedToken: string,
): boolean {
  if (!suppliedToken || !/^[A-Za-z0-9_-]{32,256}$/.test(expectedToken) ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(suppliedToken) ||
      suppliedToken.length !== expectedToken.length) return false;
  return timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(expectedToken));
}

export function isExpectedWhatsAppWebhookPhone(
  payload: unknown,
  expectedPhoneNumberId: string,
): boolean {
  if (!/^\d{5,30}$/.test(expectedPhoneNumberId) ||
      !payload || typeof payload !== "object" || !("entry" in payload) ||
      !Array.isArray(payload.entry)) return false;

  const messageChanges: Array<{ phoneNumberId: unknown; displayPhone: string }> = [];
  for (const entry of payload.entry) {
    if (!entry || typeof entry !== "object" || !("changes" in entry) ||
        !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!change || typeof change !== "object" || !("field" in change) ||
          change.field !== "messages" || !("value" in change) ||
          !change.value || typeof change.value !== "object" ||
          !("metadata" in change.value) || !change.value.metadata ||
          typeof change.value.metadata !== "object" ||
          !("phone_number_id" in change.value.metadata) ||
          !("display_phone_number" in change.value.metadata) ||
          typeof change.value.metadata.display_phone_number !== "string") continue;
      messageChanges.push({
        phoneNumberId: change.value.metadata.phone_number_id,
        displayPhone: change.value.metadata.display_phone_number,
      });
    }
  }
  return messageChanges.length > 0 && messageChanges.every((item) => {
    try {
      const displayPhone = item.displayPhone.startsWith("+")
        ? item.displayPhone
        : `+${item.displayPhone}`;
      return item.phoneNumberId === expectedPhoneNumberId &&
        normalizeWhatsAppE164(displayPhone) === JATA_FOODS_WHATSAPP_NUMBER;
    } catch {
      return false;
    }
  });
}
