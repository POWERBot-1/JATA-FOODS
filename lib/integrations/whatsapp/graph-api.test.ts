import { describe, expect, it, vi } from "vitest";
import {
  buildTemplatePayload,
  classifyGraphFailure,
  isLiveSendingArmed,
  isNumericId,
  isSupportedApiVersion,
  resolveGraphApiConfig,
  sendWhatsAppTemplateMessage,
  type GraphApiConfig,
} from "./graph-api";

const CONFIG: GraphApiConfig = {
  phoneNumberId: "109876543210987",
  accessToken: "EAAG" + "x".repeat(100),
  apiVersion: "v21.0",
  wabaId: null,
};

const ENV = {
  WHATSAPP_ACCESS_TOKEN: "EAAG" + "x".repeat(100),
  WHATSAPP_PHONE_NUMBER_ID: "109876543210987",
  WHATSAPP_CLOUD_API_VERSION: "v21.0",
};

describe("Graph API configuration resolution", () => {
  it("accepts the existing WHATSAPP_* names", () => {
    const resolved = resolveGraphApiConfig(ENV);
    expect(resolved.error).toBeNull();
    expect(resolved.config).toMatchObject({
      phoneNumberId: ENV.WHATSAPP_PHONE_NUMBER_ID,
      apiVersion: "v21.0",
    });
    expect(resolved.sources).toMatchObject({
      accessToken: "WHATSAPP_ACCESS_TOKEN",
      phoneNumberId: "WHATSAPP_PHONE_NUMBER_ID",
      apiVersion: "WHATSAPP_CLOUD_API_VERSION",
    });
  });

  it("accepts META_* aliases so a partial rename cannot break the integration", () => {
    const resolved = resolveGraphApiConfig({
      META_ACCESS_TOKEN: "EAAG" + "y".repeat(100),
      META_PHONE_NUMBER_ID: "222333444555666",
      META_API_VERSION: "v22.0",
      META_WABA_ID: "999888777666555",
    });
    expect(resolved.error).toBeNull();
    expect(resolved.config).toMatchObject({
      phoneNumberId: "222333444555666",
      apiVersion: "v22.0",
      wabaId: "999888777666555",
    });
  });

  it("prefers the deployed name when both are set, so a stale alias cannot win", () => {
    const resolved = resolveGraphApiConfig({
      ...ENV,
      META_PHONE_NUMBER_ID: "999999999999999",
      META_API_VERSION: "v19.0",
    });
    expect(resolved.config?.phoneNumberId).toBe(ENV.WHATSAPP_PHONE_NUMBER_ID);
    expect(resolved.config?.apiVersion).toBe("v21.0");
    expect(resolved.sources.phoneNumberId).toBe("WHATSAPP_PHONE_NUMBER_ID");
  });

  it("reports the exact missing variable names and never invents a value", () => {
    const resolved = resolveGraphApiConfig({});
    expect(resolved.config).toBeNull();
    expect(resolved.error).toBe("GRAPH_API_NOT_CONFIGURED");
    expect(resolved.missing).toEqual([
      "WHATSAPP_ACCESS_TOKEN",
      "WHATSAPP_PHONE_NUMBER_ID",
      "WHATSAPP_CLOUD_API_VERSION",
    ]);
  });

  it("refuses placeholder values rather than sending them to Meta", () => {
    for (const placeholder of [
      "REPLACE_WITH_META_SYSTEM_USER_ACCESS_TOKEN",
      "REPLACE_WITH_META_PHONE_NUMBER_ID",
      "<your-token>",
    ]) {
      const resolved = resolveGraphApiConfig({
        ...ENV,
        WHATSAPP_ACCESS_TOKEN: placeholder,
        WHATSAPP_PHONE_NUMBER_ID: placeholder,
      });
      expect(resolved.config).toBeNull();
      expect(resolved.error).toBe("GRAPH_API_PLACEHOLDER_VALUE");
    }
  });

  it("rejects short, oversized or header-injecting tokens before any request", () => {
    for (const token of ["short", "x".repeat(8193), "x".repeat(40) + "\r\nforged: header"]) {
      expect(resolveGraphApiConfig({ ...ENV, WHATSAPP_ACCESS_TOKEN: token }).config).toBeNull();
    }
  });

  it("rejects a phone number ID that is not numeric and an unpinned version", () => {
    expect(resolveGraphApiConfig({ ...ENV, WHATSAPP_PHONE_NUMBER_ID: "+254724317010" }).config).toBeNull();
    expect(resolveGraphApiConfig({ ...ENV, WHATSAPP_CLOUD_API_VERSION: "latest" }).config).toBeNull();
    expect(isNumericId("12345")).toBe(true);
    expect(isNumericId("1234")).toBe(false);
    expect(isSupportedApiVersion("v21.0")).toBe(true);
    expect(isSupportedApiVersion("21.0")).toBe(false);
  });

  it("requires both arming switches", () => {
    expect(isLiveSendingArmed({ WHATSAPP_PROVIDER: "meta_cloud_api", ENABLE_LIVE_WHATSAPP: "true" })).toBe(true);
    expect(isLiveSendingArmed({ WHATSAPP_PROVIDER: "meta_cloud_api" })).toBe(false);
    expect(isLiveSendingArmed({ ENABLE_LIVE_WHATSAPP: "true" })).toBe(false);
    expect(isLiveSendingArmed({})).toBe(false);
  });

  it("never exposes the token through the log description", () => {
    const resolved = resolveGraphApiConfig(ENV);
    const described = JSON.stringify(resolved.sources);
    expect(described).not.toContain(ENV.WHATSAPP_ACCESS_TOKEN);
    expect(described).toContain("WHATSAPP_ACCESS_TOKEN");
  });
});

describe("Graph API request payload", () => {
  it("builds Meta's documented template envelope with bare-digit recipient", () => {
    const payload = buildTemplatePayload({ to: "+254700000000", templateName: "order_update", languageCode: "en" });
    expect(payload).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "254700000000",
      type: "template",
      template: { name: "order_update", language: { code: "en" } },
    });
  });

  it("omits components when none are supplied rather than sending an empty array", () => {
    const payload = buildTemplatePayload({ to: "+254700000000", templateName: "t", languageCode: "en", components: [] });
    expect(payload.template).not.toHaveProperty("components");
  });
});

describe("Graph API failure classification", () => {
  it("marks 429 retryable and keeps Meta's retry-after", () => {
    const error = classifyGraphFailure(429, { error: { message: "too many", code: 130429 } }, "30");
    expect(error.kind).toBe("RETRYABLE");
    expect(error.graphCode).toBe(130429);
    expect(error.retryAfterSeconds).toBe(30);
  });

  it("recognizes documented Meta throttling codes on HTTP 400 without retrying", () => {
    for (const code of [4, 80007, 130429, 131056]) {
      expect(classifyGraphFailure(400, { error: { code } }, "45")).toMatchObject({ kind: "RETRYABLE", graphCode: code, retryAfterSeconds: 45 });
    }
    expect(classifyGraphFailure(500, { error: { code: 130429 } }, null).kind).toBe("UNKNOWN");
  });

  it("treats 5xx and HTTP 408 as UNKNOWN and ordinary 4xx as permanent", () => {
    expect(classifyGraphFailure(503, {}, null).kind).toBe("UNKNOWN");
    expect(classifyGraphFailure(408, {}, null).kind).toBe("UNKNOWN");
    expect(classifyGraphFailure(400, { error: { code: 132000 } }, null).kind).toBe("PERMANENT");
    expect(classifyGraphFailure(401, { error: { code: 190 } }, null).kind).toBe("PERMANENT");
  });

  it("never propagates provider text, including echoed tokens or recipient data", () => {
    const error = classifyGraphFailure(400, { error: { message: `${CONFIG.accessToken} +15550100123 private content` } }, null);
    expect(error.message).toBe("Graph API request failed with status 400");
    expect(JSON.stringify(error)).not.toContain(CONFIG.accessToken);
    expect(error.message).not.toContain("+15550100123");
  });

  it("only accepts bounded integer Retry-After values", () => {
    expect(classifyGraphFailure(429, {}, "86401").retryAfterSeconds).toBeNull();
    expect(classifyGraphFailure(429, {}, "1.5").retryAfterSeconds).toBeNull();
    expect(classifyGraphFailure(429, {}, "20").retryAfterSeconds).toBe(20);
  });
});

describe("Graph API transport", () => {
  function respond(status: number, body: unknown) {
    return vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  }

  it("posts to the versioned phone-number endpoint with a bearer token", async () => {
    const fetchImpl = respond(200, { messages: [{ id: "wamid.OK" }] });
    const result = await sendWhatsAppTemplateMessage(
      CONFIG,
      { to: "+254700000000", templateName: "order_update", languageCode: "en" },
      { fetchImpl },
    );
    expect(result).toEqual({ providerMessageId: "wamid.OK" });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v21.0/109876543210987/messages");
    expect((init as RequestInit).method).toBe("POST");
    expect((init as { headers: Record<string, string> }).headers.Authorization).toBe(`Bearer ${CONFIG.accessToken}`);
  });

  it("makes exactly one attempt — it never retries a send on its own", async () => {
    const fetchImpl = respond(429, { error: { code: 130429 } });
    await expect(sendWhatsAppTemplateMessage(
      CONFIG, { to: "+254700000000", templateName: "t", languageCode: "en" }, { fetchImpl },
    )).rejects.toMatchObject({ kind: "RETRYABLE" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports a dropped connection as UNKNOWN rather than as a hard failure", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(sendWhatsAppTemplateMessage(
      CONFIG, { to: "+254700000000", templateName: "t", languageCode: "en" }, { fetchImpl },
    )).rejects.toMatchObject({ kind: "UNKNOWN", status: null });
  });

  it("treats a 200 with no message id as a failure", async () => {
    const fetchImpl = respond(200, { messaging_product: "whatsapp", messages: [] });
    await expect(sendWhatsAppTemplateMessage(
      CONFIG, { to: "+254700000000", templateName: "t", languageCode: "en" }, { fetchImpl },
    )).rejects.toMatchObject({ kind: "UNKNOWN" });
  });

  it("treats an oversized successful response as unknown and does not retry", async () => {
    const fetchImpl = respond(200, { messages: [{ id: "wamid.OK" }], padding: "x".repeat(70_000) });
    await expect(sendWhatsAppTemplateMessage(
      CONFIG, { to: "+15550100123", templateName: "t", languageCode: "en" }, { fetchImpl },
    )).rejects.toMatchObject({ kind: "UNKNOWN" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never puts an echoed access token into a thrown error", async () => {
    const fetchImpl = respond(401, { error: { message: `invalid ${CONFIG.accessToken}`, code: 190 } });
    const error = await sendWhatsAppTemplateMessage(
      CONFIG, { to: "+254700000000", templateName: "t", languageCode: "en" }, { fetchImpl },
    ).catch((e: unknown) => e as Error);
    expect(JSON.stringify({ m: (error as Error).message })).not.toContain(CONFIG.accessToken);
    expect((error as Error).message).not.toContain(CONFIG.accessToken);
  });
});
