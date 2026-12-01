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
  /** Non-identifying counts of events that require manual review of the durable receipt. */
  unhandled: { inbound: number; statuses: number; other: number; explicitOptOut: number };
  /** Sender addresses from malformed STOP messages, retained only for revocation processing. */
  unhandledOptOutAddresses: string[];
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
  if (typeof value !== "string" || !/^[1-9]\d{7,14}$/.test(value)) return null;
  return `+${value}`;
}

function eventDate(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{1,12}$/.test(value)) return null;
  const milliseconds = Number(value) * 1000;
  if (!Number.isSafeInteger(milliseconds)) return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isExplicitOptOut(text: string | null): boolean {
  return /^(stop|unsubscribe|cancel|end|quit)$/i.test(text?.trim() ?? "");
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
      text: stringValue(button.title)?.slice(0, 4096) ?? null,
      interactiveId: stringValue(button.id)?.slice(0, 512) ?? null,
    };
    const list = record(interactive.list_reply);
    if (list) return {
      kind: "list_reply",
      text: stringValue(list.title)?.slice(0, 4096) ?? null,
      interactiveId: stringValue(list.id)?.slice(0, 512) ?? null,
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
  const unhandled = { inbound: 0, statuses: 0, other: 0, explicitOptOut: 0 };
  const unhandledOptOutAddresses: string[] = [];

  for (const rawEntry of root.entry) {
    const entry = record(rawEntry);
    if (!entry || !Array.isArray(entry.changes)) continue;

    for (const rawChange of entry.changes) {
      const change = record(rawChange);
      if (!change || change.field !== "messages") continue;
      const value = record(change.value);
      if (!value) continue;
      // Meta can report asynchronous errors at change.value.errors, outside
      // messages and statuses. Keep them visible for review, without copying
      // their potentially sensitive text into audit metadata.
      if ("errors" in value) {
        unhandled.other += Array.isArray(value.errors) ? value.errors.length : 1;
      } else if (!("messages" in value) && !("statuses" in value)) {
        unhandled.other += 1;
      }

      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      const profileByPhone = new Map<string, string>();
      for (const rawContact of contacts) {
        const contact = record(rawContact);
        const profile = record(contact?.profile);
        const waId = phone(contact?.wa_id);
        const name = stringValue(profile?.name);
        if (waId && name) profileByPhone.set(waId, name.slice(0, 160));
      }

      if ("messages" in value && !Array.isArray(value.messages)) unhandled.inbound += 1;
      if (Array.isArray(value.messages)) {
        for (const rawMessage of value.messages) {
          const message = record(rawMessage);
          if (!message) { unhandled.inbound += 1; continue; }
          const id = stringValue(message.id);
          const from = phone(message.from);
          const timestamp = eventDate(message.timestamp);
          // Meta may omit the phone number for a business-scoped user ID. Do not
          // invent an E.164 identity or silently discard the original event.
          if (!id || id.length > 1024 || !from || !timestamp) {
            unhandled.inbound += 1;
            if (isExplicitOptOut(extractText(message).text)) {
              unhandled.explicitOptOut += 1;
              // Revoke consent even when a STOP has a malformed provider ID or timestamp.
              if (from) unhandledOptOutAddresses.push(from);
            }
            continue;
          }
          const extracted = extractText(message);
          inbound.push({
            providerMessageId: id,
            fromE164: from,
            timestamp,
            ...extracted,
            profileName: profileByPhone.get(from) ?? null,
            requestsOptOut: isExplicitOptOut(extracted.text),
          });
        }
      }

      if ("statuses" in value && !Array.isArray(value.statuses)) unhandled.statuses += 1;
      if (Array.isArray(value.statuses)) {
        for (const rawStatus of value.statuses) {
          const status = record(rawStatus);
          if (!status) { unhandled.statuses += 1; continue; }
          const id = stringValue(status.id);
          const recipient = phone(status.recipient_id);
          const timestamp = eventDate(status.timestamp);
          const state = status.status;
          if (!id || id.length > 1024 || !recipient || !timestamp ||
              (state !== "sent" && state !== "delivered" && state !== "read" && state !== "failed")) {
            unhandled.statuses += 1;
            continue;
          }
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

  return { inbound, statuses, unhandled, unhandledOptOutAddresses: [...new Set(unhandledOptOutAddresses)] };
}
