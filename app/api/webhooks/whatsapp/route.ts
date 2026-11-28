import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { verifyWhatsAppWebhookToken } from "@/lib/integrations/whatsapp/cloud-api";
import { ingestVerifiedWhatsAppWebhook, WhatsAppWebhookIngestError } from "@/lib/services/whatsapp-webhook-ingest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_WEBHOOK_BYTES = 3 * 1024 * 1024;

function response(body: string, status: number, contentType = "application/json") {
  return new NextResponse(body, {
    status,
    headers: { "Content-Type": contentType, "Cache-Control": "no-store" },
  });
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const mode = params.get("hub.mode");
  const suppliedToken = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge");
  const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN ?? "";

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
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return response("Unsupported media type", 415, "text/plain; charset=utf-8");
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_WEBHOOK_BYTES) {
    return response("Payload too large", 413, "text/plain; charset=utf-8");
  }

  const rawBody = await readBodyLimited(request);
  if (!rawBody) return response("Payload too large or empty", 413, "text/plain; charset=utf-8");

  try {
    const result = await ingestVerifiedWhatsAppWebhook(db, {
      rawBody,
      signatureHeader: request.headers.get("x-hub-signature-256"),
      appSecret: process.env.WHATSAPP_APP_SECRET ?? "",
      businessPhoneE164: process.env.WHATSAPP_BUSINESS_PHONE_E164 ?? "",
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID ?? "",
    });
    return response(result === "duplicate" ? "EVENT_ALREADY_RECEIVED" : "EVENT_ACCEPTED", 200, "text/plain; charset=utf-8");
  } catch (error) {
    if (error instanceof WhatsAppWebhookIngestError) {
      if (error.code === "INVALID_SIGNATURE") return response("Invalid signature", 401, "text/plain; charset=utf-8");
      if (error.code === "INVALID_PAYLOAD") return response("Invalid WhatsApp webhook payload", 400, "text/plain; charset=utf-8");
      if (error.code === "PHONE_MISMATCH") return response("WhatsApp phone number configuration mismatch", 403, "text/plain; charset=utf-8");
    }
    return response("Temporary processing failure", 503, "text/plain; charset=utf-8");
  }
}
