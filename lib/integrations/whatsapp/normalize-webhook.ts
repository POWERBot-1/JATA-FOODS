export type WhatsAppInboundKind = "text" | "button_reply" | "list_reply" | "unsupported";
export type WhatsAppDeliveryState = "sent" | "delivered" | "read" | "failed";

export interface NormalizedWhatsAppInbound {
  providerMessageId: string;
  fromE164: string;
  timestamp: Date;
  kind: WhatsAppInboundKind;
  text: string | null;
  interactiveId: string | null;
  profileName: string | null;
  requestsOptOut: boolean;
}

export interface NormalizedWhatsAppStatus {
  providerMessageId: string;
  state: WhatsAppDeliveryState;
  timestamp: Date;
  recipientE164: string;
  errorCode: string | null;
}

export interface NormalizedWhatsAppEvents {
  inbound: NormalizedWhatsAppInbound[];
  statuses: NormalizedWhatsAppStatus[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function phone(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{8,15}$/.test(value)) return null;
  return `+${value}`;
}

function eventDate(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{1,12}$/.test(value)) return null;
  const milliseconds = Number(value) * 1000;
  if (!Number.isSafeInteger(milliseconds)) return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date;
}

function extractText(message: Record<string, unknown>): {
  kind: WhatsAppInboundKind;
  text: string | null;
  interactiveId: string | null;
} {
  const text = record(message.text);
  if (text && typeof text.body === "string") {
    return { kind: "text", text: text.body.slice(0, 4096), interactiveId: null };
  }
  const interactive = record(message.interactive);
  if (interactive) {
    const button = record(interactive.button_reply);
    if (button) return {
      kind: "button_reply",
      text: stringValue(button.title),
      interactiveId: stringValue(button.id),
    };
    const list = record(interactive.list_reply);
    if (list) return {
      kind: "list_reply",
      text: stringValue(list.title),
      interactiveId: stringValue(list.id),
    };
  }
  return { kind: "unsupported", text: null, interactiveId: null };
}

/**
 * Converts a previously signature-verified Meta webhook payload into bounded,
 * provider-neutral events. This function performs no database writes, sends,
 * order creation or consent mutation.
 */
export function normalizeWhatsAppWebhook(payload: unknown): NormalizedWhatsAppEvents {
  const root = record(payload);
  if (!root || root.object !== "whatsapp_business_account" || !Array.isArray(root.entry)) {
    throw new Error("INVALID_WHATSAPP_WEBHOOK_PAYLOAD");
  }

  const inbound: NormalizedWhatsAppInbound[] = [];
  const statuses: NormalizedWhatsAppStatus[] = [];

  for (const rawEntry of root.entry) {
    const entry = record(rawEntry);
    if (!entry || !Array.isArray(entry.changes)) continue;

    for (const rawChange of entry.changes) {
      const change = record(rawChange);
      if (!change || change.field !== "messages") continue;
      const value = record(change.value);
      if (!value) continue;

      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      const profileByPhone = new Map<string, string>();
      for (const rawContact of contacts) {
        const contact = record(rawContact);
        const profile = record(contact?.profile);
        const waId = phone(contact?.wa_id);
        const name = stringValue(profile?.name);
        if (waId && name) profileByPhone.set(waId, name.slice(0, 160));
      }

      if (Array.isArray(value.messages)) {
        for (const rawMessage of value.messages) {
          const message = record(rawMessage);
          if (!message) continue;
          const id = stringValue(message.id);
          const from = phone(message.from);
          const timestamp = eventDate(message.timestamp);
          if (!id || !from || !timestamp) continue;
          const extracted = extractText(message);
          const normalizedText = extracted.text?.trim() ?? "";
          inbound.push({
            providerMessageId: id,
            fromE164: from,
            timestamp,
            ...extracted,
            profileName: profileByPhone.get(from) ?? null,
            requestsOptOut: /^(stop|unsubscribe|cancel|end|quit)$/i.test(normalizedText),
          });
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const rawStatus of value.statuses) {
          const status = record(rawStatus);
          if (!status) continue;
          const id = stringValue(status.id);
          const recipient = phone(status.recipient_id);
          const timestamp = eventDate(status.timestamp);
          const state = status.status;
          if (!id || !recipient || !timestamp ||
              (state !== "sent" && state !== "delivered" && state !== "read" && state !== "failed")) continue;
          const errors = Array.isArray(status.errors) ? status.errors : [];
          const firstError = record(errors[0]);
          const errorCode = firstError && (typeof firstError.code === "string" || typeof firstError.code === "number")
            ? String(firstError.code).slice(0, 64)
            : null;
          statuses.push({ providerMessageId: id, state, timestamp, recipientE164: recipient, errorCode });
        }
      }
    }
  }

  return { inbound, statuses };
}
