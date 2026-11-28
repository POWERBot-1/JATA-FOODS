import type { PrismaClient } from "@prisma/client";
import { normalizeWhatsAppE164, sendWhatsAppTemplate, type SendWhatsAppTemplateInput } from "../integrations/whatsapp/cloud-api";

export async function sendConsentedWhatsAppTemplate(
  db: PrismaClient,
  input: SendWhatsAppTemplateInput & { buyerId: string },
): Promise<{ providerMessageId: string }> {
  const recipient = normalizeWhatsAppE164(input.to);
  const consent = await db.messagingConsent.findUnique({
    where: {
      buyerId_channel_address: {
        buyerId: input.buyerId,
        channel: "WHATSAPP",
        address: recipient,
      },
    },
    select: { status: true },
  });
  if (consent?.status !== "GRANTED") {
    throw new Error("WhatsApp messaging requires active, recorded buyer consent");
  }

  return sendWhatsAppTemplate({
    to: recipient,
    templateName: input.templateName,
    languageCode: input.languageCode,
    components: input.components,
  });
}
