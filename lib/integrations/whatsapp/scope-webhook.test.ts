import { describe, expect, it } from "vitest";
import { isExpectedWhatsAppWebhookPhone } from "./cloud-api";
import { normalizeWhatsAppWebhook } from "./normalize-webhook";
import { scopeWhatsAppWebhook } from "./scope-webhook";

const waba = "1577507910876637";
const phoneId = "1410689095470986";
const number = "+254724317010";
const metadata = { phone_number_id: phoneId, display_phone_number: number.slice(1) };
const stop = { id: "wamid.scoped-stop", from: "12025550123", timestamp: "1795881700", type: "text", text: { body: "STOP" } };
const messages = { field: "messages", value: { metadata, messages: [stop] } };
const root = (entry: unknown[]) => ({ object: "whatsapp_business_account", entry });
const entry = (id: unknown, changes: unknown[]) => ({ id, changes });
const scope = (payload: unknown) => scopeWhatsAppWebhook(payload, phoneId, waba, number);

describe("signature-verified WhatsApp callback projection", () => {
  it("keeps a scoped STOP while retaining scoped unsupported data and redacting unscoped data", () => {
    const payload = root([entry(waba, [
      { field: "history", value: { private: "unscoped-private" } }, messages,
      { field: "smb_app_state_sync", value: { metadata, private: "scoped-review-only" } },
      { field: "messages", value: { messages: [{ ...stop, text: { body: "unscoped-stop" } }] } },
    ])]);
    const projected = scope(payload)!;
    expect(projected).toMatchObject({ messageChangeCount: 1, unsupportedScopedCount: 1, unscopedCount: 2, foreignCount: 0 });
    expect(isExpectedWhatsAppWebhookPhone(projected.payload, phoneId, waba, number)).toBe(true);
    expect(normalizeWhatsAppWebhook(projected.payload).inbound).toMatchObject([{ providerMessageId: stop.id, requestsOptOut: true }]);
    expect(JSON.stringify(projected.payload)).toContain("scoped-review-only");
    expect(JSON.stringify(projected.payload)).not.toContain("unscoped-private");
    expect(JSON.stringify(projected.payload)).not.toContain("unscoped-stop");
  });

  it("never retains or processes foreign WABAs or phones in a mixed callback", () => {
    const foreign = { field: "messages", value: { metadata: { phone_number_id: "999999999999999", display_phone_number: "12025550101" },
      messages: [{ ...stop, id: "wamid.foreign-private" }] } };
    const projected = scope(root([entry("999999999999999", [messages]), entry(waba, [foreign, messages])]))!;
    expect(projected.foreignCount).toBe(2);
    expect(projected.unscopedCount).toBe(0);
    expect(JSON.stringify(projected.payload)).not.toContain("wamid.foreign-private");
    expect(normalizeWhatsAppWebhook(projected.payload).inbound).toHaveLength(1);
    expect(isExpectedWhatsAppWebhookPhone(projected.payload, phoneId, waba, number)).toBe(true);
  });

  it("treats missing or conflicting account/phone identifiers as ambiguous rather than trusted", () => {
    const conflicting = { field: "messages", value: { metadata: { phone_number_id: "999999999999999", display_phone_number: number.slice(1) }, messages: [stop] } };
    const projected = scope(root([entry(undefined, [messages]), entry(waba, [conflicting, messages]), null]))!;
    expect(projected).toMatchObject({ unscopedCount: 3, foreignCount: 0, messageChangeCount: 1 });
    expect(normalizeWhatsAppWebhook(projected.payload).inbound).toHaveLength(1);
  });

  it("permits exact-phone unsupported-only receipts for review without inventing a messages change", () => {
    const projected = scope(root([entry(waba, [{ field: "history", value: { metadata, history: [] } }])]))!;
    expect(projected).toMatchObject({ messageChangeCount: 0, unsupportedScopedCount: 1 });
    expect(normalizeWhatsAppWebhook(projected.payload).inbound).toEqual([]);
    expect(isExpectedWhatsAppWebhookPhone(projected.payload, phoneId, waba, number)).toBe(false);
    expect(scope(root([entry(waba, [{ field: "history", value: {} }])]))).toBeNull();
    expect(scope(root([entry("999999999999999", [messages])]))).toBeNull();
  });

  it("isolates unsafe JSONB text and nesting without losing a safe STOP or inventing an ID", () => {
    let deep: unknown = "bottom";
    for (let i = 0; i < 40; i += 1) deep = { child: deep };
    const bad = { id: "wamid.bad\u0000id", from: "12025550124", timestamp: "1795881700", type: "text", text: { body: "STOP" } };
    const ordinary = { id: "wamid.safe", from: "12025550125", timestamp: "1795881701", type: "text", text: { body: "hello" } };
    const input = root([entry(waba, [{ field: "messages", value: { metadata, messages: [bad, ordinary, stop], extra: deep } }])]);
    const projected = scope(input)!;
    expect(projected.sanitizedCount).toBe(2);
    expect(JSON.stringify(projected.payload)).not.toContain("\\u0000");
    const events = normalizeWhatsAppWebhook(projected.payload);
    expect(events.inbound.map((event) => event.providerMessageId)).toEqual([ordinary.id, stop.id]);
    expect(events.unhandled).toMatchObject({ inbound: 1, explicitOptOut: 1 });
    expect(events.unhandledOptOutAddresses).toEqual(["+12025550124"]);
  });

  it("rejects malformed roots before attempting any projection", () => {
    expect(() => scope({ object: "wrong", entry: [] })).toThrow("INVALID_WHATSAPP_WEBHOOK_PAYLOAD");
    expect(() => scope(null)).toThrow("INVALID_WHATSAPP_WEBHOOK_PAYLOAD");
  });
});
