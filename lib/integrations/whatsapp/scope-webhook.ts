import { isExpectedWhatsAppWebhookPhone, normalizeWhatsAppE164 } from "./cloud-api";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

// PostgreSQL jsonb rejects NUL and unpaired UTF-16 surrogates. A bounded
// projection prevents one malformed event from rolling back a separate STOP.
const BAD_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_DEPTH = 32;

function safeJson(input: unknown, depth = 0): { value: Json; changed: boolean } {
  if (depth > MAX_DEPTH) return { value: null, changed: true };
  if (input === null || typeof input === "boolean") return { value: input, changed: false };
  if (typeof input === "string") {
    const value = input.replace(BAD_TEXT, "\uFFFD");
    return { value, changed: value !== input };
  }
  if (typeof input === "number") return Number.isFinite(input)
    ? { value: input, changed: false } : { value: null, changed: true };
  if (Array.isArray(input)) {
    let changed = false;
    const value = input.map((item) => {
      const result = safeJson(item, depth + 1); changed ||= result.changed; return result.value;
    });
    return { value, changed };
  }
  const object = record(input);
  if (!object) return { value: null, changed: true };
  const value: JsonObject = Object.create(null);
  let changed = false;
  for (const [key, item] of Object.entries(object)) {
    // Do not merge distinct unsafe keys into a single repaired key.
    if (key.replace(BAD_TEXT, "\uFFFD") !== key) { changed = true; continue; }
    const result = safeJson(item, depth + 1);
    changed ||= result.changed;
    value[key] = result.value;
  }
  return { value, changed };
}

/**
 * Keep independently well-formed messages usable even if a sibling contains
 * invalid JSONB text. A repaired message/status is deliberately made
 * unhandled rather than inventing a provider ID; recognizable STOP text and a
 * valid sender remain available to the normalizer for immediate suppression.
 */
function cleanMessagesChange(change: Record<string, unknown>): { change: JsonObject; sanitizedCount: number } {
  const rawValue = record(change.value)!; // exact phone routing already proved an object
  const safeValue: JsonObject = Object.create(null);
  let sanitizedCount = 0;
  for (const [key, item] of Object.entries(rawValue)) {
    if (key.replace(BAD_TEXT, "\uFFFD") !== key) { sanitizedCount += 1; continue; }
    if ((key === "messages" || key === "statuses") && Array.isArray(item)) {
      safeValue[key] = item.map((event) => {
        const cleaned = safeJson(event);
        if (cleaned.changed) {
          sanitizedCount += 1;
          const eventObject = record(cleaned.value);
          if (eventObject) eventObject.id = null;
        }
        return cleaned.value;
      });
    } else {
      const cleaned = safeJson(item);
      if (cleaned.changed) sanitizedCount += 1;
      safeValue[key] = cleaned.value;
    }
  }
  // Only the provider-defined field and value are needed for processing. This
  // avoids retaining unrelated content outside the phone-scoped value.
  return { change: { field: "messages", value: safeValue }, sanitizedCount };
}

export interface ScopedWhatsAppWebhook {
  payload: JsonObject;
  messageChangeCount: number;
  unsupportedScopedCount: number;
  unscopedCount: number;
  foreignCount: number;
  sanitizedCount: number;
}

/**
 * Project a *previously signature-verified* callback onto the one approved
 * WABA and phone. Foreign/unattributable fragments are never retained. An
 * unsupported change is retained only when its own metadata proves the exact
 * phone; otherwise just a non-identifying count is kept. At least one change
 * must independently prove the channel. The digest of the original signed bytes
 * remains the receipt key, but the stored projection is not the raw body.
 */
export function scopeWhatsAppWebhook(
  payload: unknown,
  expectedPhoneNumberId: string,
  expectedWabaId: string,
  expectedBusinessPhoneE164: string,
): ScopedWhatsAppWebhook | null {
  const root = record(payload);
  if (!root || root.object !== "whatsapp_business_account" || !Array.isArray(root.entry)) {
    throw new Error("INVALID_WHATSAPP_WEBHOOK_PAYLOAD");
  }
  const entries: Json[] = [];
  const unsupported: Json[] = [];
  let messageChangeCount = 0;
  let unscopedCount = 0;
  let foreignCount = 0;
  let sanitizedCount = 0;

  for (const rawEntry of root.entry) {
    const entry = record(rawEntry);
    if (!entry || entry.id !== expectedWabaId) {
      if (entry && typeof entry.id === "string" && /^\d{5,30}$/.test(entry.id)) foreignCount += 1;
      else unscopedCount += 1;
      continue;
    }
    if (!Array.isArray(entry.changes) || entry.changes.length === 0) { unscopedCount += 1; continue; }
    const changes: Json[] = [];
    for (const rawChange of entry.changes) {
      const change = record(rawChange);
      if (!change) { unscopedCount += 1; continue; }
      // Reuse the exact existing WABA/phone/display check even for an unknown
      // field, by testing a single equivalent messages envelope.
      const exact = isExpectedWhatsAppWebhookPhone({ object: "whatsapp_business_account", entry: [{
        id: expectedWabaId, changes: [{ field: "messages", value: change.value }],
      }] }, expectedPhoneNumberId, expectedWabaId, expectedBusinessPhoneE164);
      if (!exact) {
        const metadata = record(record(change.value)?.metadata);
        const id = metadata?.phone_number_id;
        let display: string | null = null;
        if (typeof metadata?.display_phone_number === "string") {
          try {
            const phone = metadata.display_phone_number;
            display = normalizeWhatsAppE164(phone.startsWith("+") ? phone : `+${phone}`);
          } catch { /* unknown rather than trusted */ }
        }
        // An explicitly different phone ID is foreign unless its display
        // conflicts with our number, in which case it is ambiguous and blocks.
        if (typeof id === "string" && /^\d{5,30}$/.test(id) && id !== expectedPhoneNumberId && display !== expectedBusinessPhoneE164) {
          foreignCount += 1;
        } else {
          unscopedCount += 1;
        }
        continue;
      }
      if (change.field === "messages") {
        const cleaned = cleanMessagesChange(change);
        sanitizedCount += cleaned.sanitizedCount;
        changes.push(cleaned.change);
        messageChangeCount += 1;
      } else {
        const cleaned = safeJson(change);
        if (cleaned.changed) sanitizedCount += 1;
        unsupported.push(cleaned.value);
      }
    }
    if (changes.length > 0) entries.push({ id: expectedWabaId, changes });
  }
  if (messageChangeCount === 0 && unsupported.length === 0) return null;

  const projected: JsonObject = { object: "whatsapp_business_account", entry: entries };
  if (unsupported.length || unscopedCount || foreignCount || sanitizedCount) {
    projected.jataScopeReview = { version: 1, unsupported, unscopedCount, foreignCount, sanitizedCount };
  }
  return { payload: projected, messageChangeCount, unsupportedScopedCount: unsupported.length,
    unscopedCount, foreignCount, sanitizedCount };
}
