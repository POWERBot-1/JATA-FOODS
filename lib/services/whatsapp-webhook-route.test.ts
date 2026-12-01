import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ ingest: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/whatsapp-webhook-ingest", async (original) => {
  const actual = await original<typeof import("@/lib/services/whatsapp-webhook-ingest")>();
  return { ...actual, ingestVerifiedWhatsAppWebhook: mocks.ingest };
});
import { GET, POST } from "../../app/api/webhooks/whatsapp/route";
import { WhatsAppWebhookIngestError } from "./whatsapp-webhook-ingest";

const keys = ["WHATSAPP_VERIFY_TOKEN", "META_VERIFY_TOKEN", "WHATSAPP_APP_SECRET", "META_APP_SECRET",
  "WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "WHATSAPP_BUSINESS_PHONE_E164", "WHATSAPP_BUSINESS_ACCOUNT_ID", "META_WABA_ID", "WHATSAPP_WABA_ID"] as const;
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const verifyToken = "synthetic_verify_token_12345678901234567890";

beforeEach(() => { for (const key of keys) delete process.env[key]; vi.clearAllMocks(); });
afterEach(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });

describe("WhatsApp webhook HTTP route", () => {
  it("returns the exact challenge for a valid alias token, and rejects wrong tokens or mode", async () => {
    process.env.META_VERIFY_TOKEN = verifyToken;
    const params = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": verifyToken, "hub.challenge": "synthetic-challenge" });
    const request = () => new NextRequest(`https://example.invalid/api/webhooks/whatsapp?${params}`);
    const response = await GET(request());
    expect(response.status).toBe(200); expect(await response.text()).toBe("synthetic-challenge");
    params.set("hub.verify_token", "wrong_token_1234567890123456789012345");
    expect((await GET(request())).status).toBe(403);
    params.set("hub.verify_token", verifyToken); params.set("hub.mode", "unsubscribe");
    expect((await GET(request())).status).toBe(403);
  });

  it("rejects the public example verification token", async () => {
    process.env.WHATSAPP_VERIFY_TOKEN = "REPLACE_WITH_UNIQUE_RANDOM_SECRET_MIN_32_BYTES";
    const params = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": process.env.WHATSAPP_VERIFY_TOKEN, "hub.challenge": "x" });
    expect((await GET(new NextRequest(`https://example.invalid/api/webhooks/whatsapp?${params}`))).status).toBe(403);
  });

  it("returns a non-200 response for unsupported or mismatched changes and a 503 for persistence failures", async () => {
    const request = () => new NextRequest("https://example.invalid/api/webhooks/whatsapp", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    for (const [code, status] of [["INVALID_SIGNATURE", 401], ["INVALID_PAYLOAD", 400], ["PHONE_MISMATCH", 403], ["PERSISTENCE_FAILURE", 503]] as const) {
      mocks.ingest.mockRejectedValueOnce(new WhatsAppWebhookIngestError(code));
      const response = await POST(request());
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("bounds streamed payloads while accepting up to 3 MiB for ingestion", async () => {
    mocks.ingest.mockResolvedValue("accepted");
    const request = (body: string, contentType = "application/json") => new NextRequest("https://example.invalid/api/webhooks/whatsapp", {
      method: "POST", headers: { "content-type": contentType }, body,
    });
    expect((await POST(request("x".repeat(3 * 1024 * 1024)))).status).toBe(200);
    expect((await POST(request("x".repeat(3 * 1024 * 1024 + 1)))).status).toBe(413);
    expect((await POST(request("{}", "application/json-invalid"))).status).toBe(415);
    expect(mocks.ingest).toHaveBeenCalledTimes(1);
  });

  it("passes the exact raw bytes, signature and all inbound aliases to durable ingestion", async () => {
    process.env.META_APP_SECRET = "synthetic-app-secret-value-32-bytes";
    process.env.META_PHONE_NUMBER_ID = "1410689095470986";
    process.env.META_WABA_ID = "1577507910876637";
    process.env.WHATSAPP_BUSINESS_PHONE_E164 = "+254724317010";
    mocks.ingest.mockResolvedValue("accepted");
    const raw = '{ "synthetic": true, "spacing": 1 }';
    const signature = "sha256=" + "f".repeat(64);
    const result = await POST(new NextRequest("https://example.invalid/api/webhooks/whatsapp", {
      method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body: raw,
    }));
    expect(result.status).toBe(200);
    const input = mocks.ingest.mock.calls[0][1];
    expect(Buffer.from(input.rawBody).toString("utf8")).toBe(raw);
    expect(input.signatureHeader).toBe(signature);
    expect(input.appSecret).toBe(process.env.META_APP_SECRET);
    expect(input.phoneNumberId).toBe(process.env.META_PHONE_NUMBER_ID);
    expect(input.wabaId).toBe(process.env.META_WABA_ID);
  });
});
