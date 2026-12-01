import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  JATA_FOODS_WHATSAPP_NUMBER,
  isExpectedWhatsAppWebhookPhone,
  normalizeWhatsAppE164,
  verifyWhatsAppWebhookSignature,
} from "../integrations/whatsapp/cloud-api";

export class WhatsAppWebhookIngestError extends Error {
  constructor(readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD" | "PHONE_MISMATCH" | "PERSISTENCE_FAILURE") {
    super(code);
    this.name = "WhatsAppWebhookIngestError";
  }
}

export async function ingestVerifiedWhatsAppWebhook(
  db: PrismaClient,
  input: {
    rawBody: Uint8Array;
    signatureHeader: string | null;
    appSecret: string;
    businessPhoneE164: string;
    phoneNumberId: string;
  },
): Promise<"accepted" | "duplicate"> {
  if (!verifyWhatsAppWebhookSignature(input.rawBody, input.signatureHeader, input.appSecret)) {
    throw new WhatsAppWebhookIngestError("INVALID_SIGNATURE");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(input.rawBody).toString("utf8"));
  } catch {
    throw new WhatsAppWebhookIngestError("INVALID_PAYLOAD");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !("object" in payload) || payload.object !== "whatsapp_business_account" ||
      !("entry" in payload) || !Array.isArray(payload.entry)) {
    throw new WhatsAppWebhookIngestError("INVALID_PAYLOAD");
  }

  try {
    if (normalizeWhatsAppE164(input.businessPhoneE164) !== JATA_FOODS_WHATSAPP_NUMBER ||
        !isExpectedWhatsAppWebhookPhone(payload, input.phoneNumberId)) {
      throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
    }
  } catch (error) {
    if (error instanceof WhatsAppWebhookIngestError) throw error;
    throw new WhatsAppWebhookIngestError("PHONE_MISMATCH");
  }

  const payloadHash = createHash("sha256").update(input.rawBody).digest("hex");
  try {
    await db.$transaction(async (tx) => {
      await tx.whatsAppWebhookReceipt.create({
        data: { payloadHash, payload: payload as Prisma.InputJsonValue },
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
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return "duplicate";
    }
    throw new WhatsAppWebhookIngestError("PERSISTENCE_FAILURE");
  }
  return "accepted";
}
