import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ingestModule from "@/lib/services/whatsapp-webhook-ingest";
import { POST } from "./route";

vi.mock("@/lib/db", () => ({ db: {} }));

describe("WhatsApp webhook POST response contract", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a correlated 403 for an exact-channel phone mismatch without exposing identifiers", async () => {
    vi.spyOn(ingestModule, "ingestVerifiedWhatsAppWebhook").mockRejectedValueOnce(
      new ingestModule.WhatsAppWebhookIngestError("PHONE_MISMATCH"),
    );

    const request = new NextRequest("https://example.test/api/webhooks/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [] }),
    });

    const response = await POST(request);
    const correlationId = response.headers.get("X-Correlation-ID");

    expect(response.status).toBe(403);
    expect(correlationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.text()).resolves.toBe("WhatsApp account or phone configuration mismatch");
  });

  it("returns a correlated 415 for a non-JSON callback", async () => {
    const request = new NextRequest("https://example.test/api/webhooks/whatsapp", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not-json",
    });

    const response = await POST(request);

    expect(response.status).toBe(415);
    expect(response.headers.get("X-Correlation-ID")).toMatch(/^[0-9a-f-]{36}$/i);
  });
});
