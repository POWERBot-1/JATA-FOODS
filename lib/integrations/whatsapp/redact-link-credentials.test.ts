import { describe, expect, it } from "vitest";
import { redactWhatsAppLinkCredentials, whatsappLinkToken, whatsappLinkTokenHash } from "./redact-link-credentials";

const token = "Abcdef0123456789_-Abcdef01234567";
const other = "Zbcdef0123456789_-Abcdef01234567";
const message = (id: string, text: string) => ({ id, from: "15551234567", timestamp: "1795881700", type: "text", text: { body: text } });
const payload = (messages: ReturnType<typeof message>[]) => ({ object: "whatsapp_business_account", entry: [{ id: "1577507910876637",
  changes: [{ field: "messages", value: { metadata: { phone_number_id: "1410689095470986", display_phone_number: "254724317010" }, messages } }] }] });

describe("WhatsApp link credential redaction", () => {
  it("extracts only an exact command and hashes only valid high-entropy-shaped tokens", () => {
    expect(whatsappLinkToken(`  LINK ${token}  `)).toBe(token);
    expect(whatsappLinkToken(`LINK ${token} extra`)).toBeNull();
    expect(whatsappLinkToken(`link ${token}`)).toBeNull();
    expect(whatsappLinkTokenHash(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(() => whatsappLinkTokenHash("123456")).toThrow();
  });

  it("scrubs the same bearer throughout the projection without mutating the source", () => {
    const input = payload([message("wamid.safe", `LINK ${token}`)]);
    const value = input.entry[0].changes[0].value as typeof input.entry[0]["changes"][0]["value"] & { note: string };
    value.note = `Repeated separately: ${token}`;
    const result = redactWhatsAppLinkCredentials(input);
    expect(JSON.stringify(input).includes(token)).toBe(true);
    expect(JSON.stringify(result.payload).includes(token)).toBe(false);
    expect(result.reviewCount).toBe(0);
    expect(result.redactText(`LINK ${token}`)).toBe(`LINK [WA_LINK_SHA256:${whatsappLinkTokenHash(token)}]`);
    expect(result.redactText(`LINK ${other}`)).not.toBe(result.redactText(`LINK ${token}`));
  });

  it("makes identity-field corruption unhandled while preserving independent STOP messages", () => {
    const input = payload([message(`wamid.${token}`, `LINK ${token}`), message("wamid.stop", "STOP")]);
    const result = redactWhatsAppLinkCredentials(input);
    const value = result.payload.entry as Array<{ changes: Array<{ value: { messages: Array<{ id: string | null; text: { body: string } }> } }> }>;
    expect(result.reviewCount).toBeGreaterThan(0);
    expect(value[0].changes[0].value.messages[0].id).toBeNull();
    expect(value[0].changes[0].value.messages[1]).toMatchObject({ id: "wamid.stop", text: { body: "STOP" } });
    expect(JSON.stringify(result.payload).includes(token)).toBe(false);
  });

  it("redacts malformed LINK text and credential-bearing keys", () => {
    const input = payload([message("wamid.malformed", `Link: ${token} extra`)]);
    const withKey = input as typeof input & Record<string, unknown>;
    withKey[`private-${token}`] = "discard this key";
    const result = redactWhatsAppLinkCredentials(input);
    expect(JSON.stringify(result.payload).includes(token)).toBe(false);
    expect(result.reviewCount).toBeGreaterThan(0);
  });

  it("scrubs a bare 32-character message without rewriting an unrelated 32-character provider ID", () => {
    const ordinaryId = "X".repeat(32);
    const input = payload([message(ordinaryId, token)]);
    const result = redactWhatsAppLinkCredentials(input);
    expect(JSON.stringify(result.payload).includes(token)).toBe(false);
    expect(JSON.stringify(result.payload).includes(ordinaryId)).toBe(true);
    expect(result.redactText(token)).not.toBe(token);
  });

  it("bounds distinct-token collection and blocks review on overflow", () => {
    const tokens = Array.from({ length: 130 }, (_, index) => index.toString(16).padStart(32, "0"));
    const input = payload(tokens.map((value, index) => message(`wamid.${index}`, `LINK ${value}`)));
    const result = redactWhatsAppLinkCredentials(input);
    expect(result.reviewCount).toBeGreaterThan(0);
    for (const value of tokens) expect(JSON.stringify(result.payload).includes(value)).toBe(false);
  });
});
