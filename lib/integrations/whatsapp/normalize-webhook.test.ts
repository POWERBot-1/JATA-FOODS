import { describe, expect, it } from "vitest";
import { normalizeWhatsAppWebhook } from "./normalize-webhook";

const payload = {
  object: "whatsapp_business_account",
  entry: [{
    changes: [{
      field: "messages",
      value: {
        contacts: [{ wa_id: "254724317010", profile: { name: "JATA Buyer" } }],
        messages: [
          { id: "wamid.text-1", from: "254724317010", timestamp: "1795881600", type: "text", text: { body: "STOP" } },
          { id: "wamid.button-1", from: "254724317010", timestamp: "1795881601", type: "interactive", interactive: { button_reply: { id: "accept_quote", title: "Accept quote" } } },
          { id: "wamid.list-1", from: "254724317010", timestamp: "1795881602", type: "interactive", interactive: { list_reply: { id: "produce", title: "Fresh produce" } } },
          { id: "wamid.unknown-1", from: "254724317010", timestamp: "1795881603", type: "image" },
          { id: "bad-time", from: "254724317010", timestamp: "not-a-time", type: "text", text: { body: "hello" } },
        ],
        statuses: [
          { id: "wamid.out-1", recipient_id: "254724317010", timestamp: "1795881604", status: "delivered" },
          { id: "wamid.out-1", recipient_id: "254724317010", timestamp: "1795881605", status: "read" },
          { id: "bad-status", recipient_id: "254724317010", timestamp: "1795881605", status: "unknown" },
        ],
      },
    }],
  }],
};

describe("normalizeWhatsAppWebhook", () => {
  it("normalizes inbound text, interactive replies, opt-out intent and delivery states", () => {
    const result = normalizeWhatsAppWebhook(payload);
    expect(result.inbound).toHaveLength(4);
    expect(result.inbound[0]).toMatchObject({
      providerMessageId: "wamid.text-1",
      fromE164: "+254724317010",
      kind: "text",
      text: "STOP",
      profileName: "JATA Buyer",
      requestsOptOut: true,
    });
    expect(result.inbound[1]).toMatchObject({
      kind: "button_reply",
      interactiveId: "accept_quote",
      requestsOptOut: false,
    });
    expect(result.inbound[2]).toMatchObject({
      kind: "list_reply",
      interactiveId: "produce",
    });
    expect(result.inbound[3]).toMatchObject({
      kind: "unsupported",
      text: null,
    });
    expect(result.statuses.map((item) => item.state)).toEqual(["delivered", "read"]);
  });

  it("bounds message text and rejects malformed root payloads", () => {
    const oversized = structuredClone(payload);
    (oversized.entry[0].changes[0].value.messages[0] as { text: { body: string } }).text.body = "x".repeat(5000);
    expect(normalizeWhatsAppWebhook(oversized).inbound[0].text).toHaveLength(4096);
    expect(() => normalizeWhatsAppWebhook({ object: "wrong", entry: [] })).toThrow("INVALID_WHATSAPP_WEBHOOK_PAYLOAD");
  });

  it("does not infer opt-out from ordinary text containing the word stop", () => {
    const ordinary = structuredClone(payload);
    (ordinary.entry[0].changes[0].value.messages[0] as { text: { body: string } }).text.body = "Please stop the delivery tomorrow";
    expect(normalizeWhatsAppWebhook(ordinary).inbound[0].requestsOptOut).toBe(false);
  });
});
