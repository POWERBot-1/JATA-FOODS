import type { PrismaClient } from "@/generated/prisma/client";
import { normalizeWhatsAppE164, sendWhatsAppTemplate, type SendWhatsAppTemplateInput } from "../integrations/whatsapp/cloud-api";

export async function sendConsentedWhatsAppTemplate(
  db: PrismaClient,
  input: SendWhatsAppTemplateInput & { buyerId: string },
): Promise<{ providerMessageId: string }> {
  const recipient = normalizeWhatsAppE164(input.to);
  const [consent, addressConsents] = await Promise.all([
    db.messagingConsent.findUnique({
    where: {
      buyerId_channel_address: {
        buyerId: input.buyerId,
        channel: "WHATSAPP",
        address: recipient,
      },
    },
      select: { status: true },
    }),
    db.messagingConsent.findMany({
      where: { channel: "WHATSAPP", address: recipient },
      select: { status: true },
    }),
  ]);
  // A phone number is the delivery endpoint. Any revoked record for that
  // endpoint is a hard suppression, even if another buyer record says GRANTED.
  if (consent?.status !== "GRANTED" || addressConsents.some((record) => record.status === "REVOKED")) {
    throw new Error("WhatsApp messaging requires active, recorded buyer consent");
  }

  return sendWhatsAppTemplate({
    to: recipient,
    templateName: input.templateName,
    languageCode: input.languageCode,
    components: input.components,
  });
}
