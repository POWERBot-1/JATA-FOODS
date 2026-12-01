import { createHmac, timingSafeEqual } from "node:crypto";

// Owner-reported identifiers; these constants constrain routing, not prove Meta ownership.
export const JATA_FOODS_WHATSAPP_NUMBER = "+254724317010";
export const JATA_FOODS_WHATSAPP_PHONE_ID = "1410689095470986";
export const JATA_FOODS_WHATSAPP_WABA_ID = "1577507910876637";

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

/**
 * Resolves the app secret from either supported name.
 *
 * `WHATSAPP_APP_SECRET` is the existing repository name and therefore wins.
 * `META_APP_SECRET` is accepted as an alias because Meta's own documentation uses
 * it, and an operator who sets only that name must not end up with a webhook that
 * rejects every signature. Returns "" when nothing is set, which callers already
 * treat as fail-closed.
 */
export function resolveWhatsAppAppSecret(env: Record<string, string | undefined> = process.env): string {
  return env.WHATSAPP_APP_SECRET?.trim() || env.META_APP_SECRET?.trim() || "";
}

/** Resolves the webhook verify token from either supported name; same precedence. */
export function resolveWhatsAppVerifyToken(env: Record<string, string | undefined> = process.env): string {
  return env.WHATSAPP_VERIFY_TOKEN?.trim() || env.META_VERIFY_TOKEN?.trim() || "";
}

/** Inbound phone routing and outbound transport use the same identifier aliases. */
export function resolveWhatsAppPhoneNumberId(env: Record<string, string | undefined> = process.env): string {
  return env.WHATSAPP_PHONE_NUMBER_ID?.trim() || env.META_PHONE_NUMBER_ID?.trim() || "";
}

/** All inbound and outbound paths use the same precedence. */
export function resolveWhatsAppWabaId(env: Record<string, string | undefined> = process.env): string {
  return env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim() || env.META_WABA_ID?.trim() || env.WHATSAPP_WABA_ID?.trim() || "";
}

const PLACEHOLDER = /^(REPLACE|CHANGE|TODO|XXX|<|YOUR_|example|placeholder|dummy)/i;

export function verifyWhatsAppWebhookSignature(
  rawBody: Uint8Array,
  signatureHeader: string | null,
  appSecret: string,
): boolean {
  if (!signatureHeader || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader) ||
      appSecret.length < 32 || appSecret.length > 256 || PLACEHOLDER.test(appSecret)) {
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
      PLACEHOLDER.test(expectedToken) || !/^[A-Za-z0-9_-]{32,256}$/.test(suppliedToken) ||
      suppliedToken.length !== expectedToken.length) return false;
  return timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(expectedToken));
}

export function isExpectedWhatsAppWebhookPhone(
  payload: unknown,
  expectedPhoneNumberId: string,
  expectedWabaId: string,
  expectedBusinessPhoneE164 = JATA_FOODS_WHATSAPP_NUMBER,
): boolean {
  if (!/^\d{5,30}$/.test(expectedPhoneNumberId) || !/^\d{5,30}$/.test(expectedWabaId) ||
      !payload || typeof payload !== "object" || !("object" in payload) ||
      payload.object !== "whatsapp_business_account" || !("entry" in payload) ||
      !Array.isArray(payload.entry)) return false;

  const messageChanges: Array<{ phoneNumberId: unknown; displayPhone: string }> = [];
  for (const entry of payload.entry) {
    if (!entry || typeof entry !== "object" || !("id" in entry) || entry.id !== expectedWabaId ||
        !("changes" in entry) || !Array.isArray(entry.changes) || entry.changes.length === 0) return false;
    for (const change of entry.changes) {
      // Only the supported messages field may be acknowledged. Otherwise a
      // mixed callback could silently discard coexistence history or app echoes.
      if (!change || typeof change !== "object" || !("field" in change) ||
          change.field !== "messages") return false;
      // Every messages change must be scoped. Skipping a malformed change here
      // would allow its events to be normalized alongside a valid change for a
      // different phone, bypassing the single-business routing boundary.
      if (!("value" in change) || !change.value || typeof change.value !== "object" ||
          !("metadata" in change.value) || !change.value.metadata ||
          typeof change.value.metadata !== "object" ||
          !("phone_number_id" in change.value.metadata) ||
          !("display_phone_number" in change.value.metadata) ||
          typeof change.value.metadata.display_phone_number !== "string") return false;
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
        normalizeWhatsAppE164(displayPhone) === expectedBusinessPhoneE164;
    } catch {
      return false;
    }
  });
}
