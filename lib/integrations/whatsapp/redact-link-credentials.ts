import { createHash } from "node:crypto";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const EXACT_LINK = /^LINK ([A-Za-z0-9_-]{32})$/;
const LINK_IN_TEXT = /LINK(?:\s+|[:=]\s*)([A-Za-z0-9_-]{32})/gi;
const BARE_TOKEN = /^\s*([A-Za-z0-9_-]{32})\s*$/;
const MAX_DISTINCT_TOKENS = 128;

function record(value: Json | undefined): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

/** A link credential is a uniformly random 24-byte bearer, not a six-digit OTP. */
export function whatsappLinkToken(text: string | null): string | null {
  if (!text) return null;
  return EXACT_LINK.exec(text.trim())?.[1] ?? null;
}

export function whatsappLinkTokenHash(token: string): string {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw new Error("Invalid WhatsApp link token");
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Scrub LINK bearers throughout the scoped receipt, including malformed and
 * unsupported fragments, not just the normalized inbound row. A digest marker
 * preserves conflict detection without retaining the random bearer. If a token
 * changes a provider identity field, invalidate that event and require review
 * rather than fabricating an ID or suppressing an independent STOP.
 */
export function redactWhatsAppLinkCredentials(input: JsonObject): {
  payload: JsonObject; redactText: (text: string | null) => string | null; reviewCount: number;
} {
  const tokens = new Set<string>();
  let overflow = false;
  function addToken(token: string) {
    tokens.add(token);
    if (tokens.size > MAX_DISTINCT_TOKENS) overflow = true;
  }
  function collectString(text: string) {
    if (overflow) return;
    for (const match of text.matchAll(LINK_IN_TEXT)) {
      addToken(match[1]);
      if (overflow) return;
    }
  }
  function collect(value: Json, path: string[] = []) {
    if (overflow) return;
    if (typeof value === "string") {
      collectString(value);
      // A customer may paste the bearer without its LINK prefix. Limit this
      // conservative rule to message bodies so ordinary provider IDs survive.
      if (path.at(-2) === "text" && path.at(-1) === "body") {
        const bare = BARE_TOKEN.exec(value);
        if (bare) addToken(bare[1]);
      }
      return;
    }
    if (Array.isArray(value)) { for (const entry of value) collect(entry, path); return; }
    const object = record(value);
    if (object) for (const [key, entry] of Object.entries(object)) { collectString(key); collect(entry, [...path, key]); }
  }
  collect(input);
  if (tokens.size === 0) return { payload: input, redactText: (text) => text, reviewCount: 0 };
  // For unusually many distinct credentials, redact every long token-like
  // string and require review. This bounds regex size and avoids retaining
  // uncollected credentials in the projection.
  const pattern = overflow ? /[A-Za-z0-9_-]{32,}/g : new RegExp([...tokens].join("|"), "g");
  const replace = (text: string) => text.replace(pattern, (token) =>
    `[WA_LINK_SHA256:${createHash("sha256").update(token, "utf8").digest("hex")}]`);
  let changedKeys = 0;
  function transform(value: Json): Json {
    if (typeof value === "string") return replace(value);
    if (Array.isArray(value)) return value.map(transform);
    const object = record(value);
    if (!object) return value;
    const result: JsonObject = Object.create(null);
    for (const [key, entry] of Object.entries(object)) {
      if (replace(key) !== key) { changedKeys += 1; continue; }
      result[key] = transform(entry);
    }
    return result;
  }
  const payload = transform(input) as JsonObject;
  let changedIdentities = 0;
  const rawEntries = Array.isArray(input.entry) ? input.entry : [];
  const safeEntries = Array.isArray(payload.entry) ? payload.entry : [];
  for (let entryIndex = 0; entryIndex < rawEntries.length; entryIndex += 1) {
    const rawEntry = record(rawEntries[entryIndex]); const safeEntry = record(safeEntries[entryIndex]);
    const rawChanges = Array.isArray(rawEntry?.changes) ? rawEntry.changes : [];
    const safeChanges = Array.isArray(safeEntry?.changes) ? safeEntry.changes : [];
    for (let changeIndex = 0; changeIndex < rawChanges.length; changeIndex += 1) {
      const rawValue = record(record(rawChanges[changeIndex])?.value);
      const safeValue = record(record(safeChanges[changeIndex])?.value);
      for (const [field, identityKeys] of [
        ["messages", ["id", "from", "timestamp", "type"]],
        ["statuses", ["id", "recipient_id", "timestamp", "status"]],
      ] as const) {
        const originals = Array.isArray(rawValue?.[field]) ? rawValue[field] : [];
        const projections = Array.isArray(safeValue?.[field]) ? safeValue[field] : [];
        for (let index = 0; index < originals.length; index += 1) {
          const original = record(originals[index]); const projected = record(projections[index]);
          if (original && projected && identityKeys.some((key) => original[key] !== projected[key])) {
            projected.id = null;
            changedIdentities += 1;
          }
        }
      }
    }
  }
  return { payload, redactText: (text) => text === null ? null : replace(text),
    reviewCount: changedKeys + changedIdentities + (overflow ? 1 : 0) };
}
