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

export function normalizeWhatsAppE164(value: string): string {
  const normalized = value.replace(/[\s()-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) {
    throw new Error("WhatsApp recipient must be a valid E.164 number");
  }
  return normalized;
}

/** No environment setting can activate a real provider in this increment. */
export async function sendWhatsAppTemplate(input: SendWhatsAppTemplateInput): Promise<{ providerMessageId: string }> {
  void input; throw new Error("Live WhatsApp sending is disabled");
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
