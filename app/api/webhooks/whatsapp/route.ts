import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveWhatsAppAppSecret, resolveWhatsAppPhoneNumberId, resolveWhatsAppWabaId, resolveWhatsAppVerifyToken, verifyWhatsAppWebhookToken } from "@/lib/integrations/whatsapp/cloud-api";
import { ingestVerifiedWhatsAppWebhook, WhatsAppWebhookIngestError } from "@/lib/services/whatsapp-webhook-ingest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Meta documents webhook payloads up to 3 MB. Accept at least that much,
// including the common binary-MiB interpretation, while still bounding memory.
const MAX_WEBHOOK_BYTES = 3 * 1024 * 1024;

function response(body: string, status: number, contentType = "application/json", correlationId?: string) {
  return new NextResponse(body, {
    status,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      ...(correlationId ? { "X-Correlation-ID": correlationId } : {}),
    },
  });
}

/** Logs only request correlation and safe reason codes. Never log request bodies, identifiers, tokens, or customer data. */
function logWebhookRejection(correlationId: string, code: string, status: number) {
  console.warn("whatsapp_webhook_rejected", JSON.stringify({ correlationId, code, status }));
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const mode = params.get("hub.mode");
  const suppliedToken = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge");
  const expectedToken = resolveWhatsAppVerifyToken();

  if (mode !== "subscribe" || !challenge || challenge.length > 1024 ||
      !verifyWhatsAppWebhookToken(suppliedToken, expectedToken)) {
    return response("Forbidden", 403, "text/plain; charset=utf-8");
  }
  return response(challenge, 200, "text/plain; charset=utf-8");
}
async function readBodyLimited(request: NextRequest): Promise<Buffer | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WEBHOOK_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function POST(request: NextRequest) {
  const correlationId = randomUUID();
  if (!/^application\\/json(?:\\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    logWebhookRejection(correlationId, "UNSUPPORTED_CONTENT_TYPE", 415);
    return response("Unsupported media type", 415, "text/plain; charset=utf-8", correlationId);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_WEBHOOK_BYTES) {
    logWebhookRejection(correlationId, "PAYLOAD_TOO_LARGE", 413);
    return response("Payload too large", 413, "text/plain; charset=utf-8", correlationId);
  }

  const rawBody = await readBodyLimited(request);
  if (!rawBody) {
    logWebhookRejection(correlationId, "EMPTY_OR_OVERSIZED_BODY", 413);
    return response("Payload too large or empty", 413, "text/plain; charset=utf-8", correlationId);
  }

  try {
    const result = await ingestVerifiedWhatsAppWebhook(db, {
      rawBody,
      signatureHeader: request.headers.get("x-hub-signature-256"),
      appSecret: resolveWhatsAppAppSecret(),
      businessPhoneE164: process.env.WHATSAPP_BUSINESS_PHONE_E164 ?? "",
      phoneNumberId: resolveWhatsAppPhoneNumberId(),
      wabaId: resolveWhatsAppWabaId(),
    });
    return response(result === "duplicate" ? "EVENT_ALREADY_RECEIVED" : "EVENT_ACCEPTED", 200, "text/plain; charset=utf-8", correlationId);
  } catch (error) {
    if (error instanceof WhatsAppWebhookIngestError) {
      if (error.code === "INVALID_SIGNATURE") {
        logWebhookRejection(correlationId, "INVALID_SIGNATURE", 401);
        return response("Invalid signature", 401, "text/plain; charset=utf-8", correlationId);
      }
      if (error.code === "INVALID_PAYLOAD") {
        logWebhookRejection(correlationId, "INVALID_PAYLOAD", 400);
        return response("Invalid WhatsApp webhook payload", 400, "text/plain; charset=utf-8", correlationId);
      }
      if (error.code === "PHONE_MISMATCH") {
        logWebhookRejection(correlationId, "PHONE_MISMATCH", 403);
        return response("WhatsApp account or phone configuration mismatch", 403, "text/plain; charset=utf-8", correlationId);
      }
      logWebhookRejection(correlationId, "PERSISTENCE_FAILURE", 503);
    } else {
      logWebhookRejection(correlationId, "UNEXPECTED_FAILURE", 503);
    }
    return response("Temporary processing failure", 503, "text/plain; charset=utf-8", correlationId);
  }
}
