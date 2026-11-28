import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { JATA_FOODS_WHATSAPP_NUMBER, isExpectedWhatsAppWebhookPhone, normalizeWhatsAppE164, verifyWhatsAppWebhookSignature, verifyWhatsAppWebhookToken } from "@/lib/integrations/whatsapp/cloud-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_WEBHOOK_BYTES = 1024 * 1024;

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

  if (mode !== "subscribe" || !challenge ||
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

  const appSecret = process.env.WHATSAPP_APP_SECRET ?? "";
  if (!verifyWhatsAppWebhookSignature(
    rawBody,
    request.headers.get("x-hub-signature-256"),
    appSecret,
  )) {
    return response("Invalid signature", 401, "text/plain; charset=utf-8");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return response("Invalid JSON", 400, "text/plain; charset=utf-8");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !("object" in payload) || payload.object !== "whatsapp_business_account" ||
      !("entry" in payload) || !Array.isArray(payload.entry)) {
    return response("Invalid WhatsApp webhook payload", 400, "text/plain; charset=utf-8");
  }

  const configuredPhone = process.env.WHATSAPP_BUSINESS_PHONE_E164 ?? "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? "";
  try {
    if (normalizeWhatsAppE164(configuredPhone) !== JATA_FOODS_WHATSAPP_NUMBER ||
        !isExpectedWhatsAppWebhookPhone(payload, phoneNumberId)) {
      return response("WhatsApp phone number configuration mismatch", 403, "text/plain; charset=utf-8");
    }
  } catch {
    return response("WhatsApp phone number is not configured", 503, "text/plain; charset=utf-8");
  }

  const payloadHash = createHash("sha256").update(rawBody).digest("hex");
  try {
    await db.$transaction(async (tx) => {
      await tx.whatsAppWebhookReceipt.create({
        data: {
          payloadHash,
          payload: payload as Prisma.InputJsonValue,
        },
      });
      await tx.outboxEvent.create({
        data: {
          aggregateType: "WHATSAPP_WEBHOOK",
          aggregateId: payloadHash,
          eventType: "whatsapp.webhook.received",
          payload: payload as Prisma.InputJsonValue,
        },
      });
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return response("EVENT_ALREADY_RECEIVED", 200, "text/plain; charset=utf-8");
    }
    return response("Temporary processing failure", 503, "text/plain; charset=utf-8");
  }

  return response("EVENT_ACCEPTED", 200, "text/plain; charset=utf-8");
}
