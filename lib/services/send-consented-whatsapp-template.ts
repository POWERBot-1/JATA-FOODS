import type { PrismaClient } from "@/generated/prisma/client";
import type { SendWhatsAppTemplateInput } from "../integrations/whatsapp/cloud-api";
/** Disabled even if consent and provider configuration exist. */
export async function sendConsentedWhatsAppTemplate(db: PrismaClient, input: SendWhatsAppTemplateInput & { buyerId: string }): Promise<{ providerMessageId: string }> {
  void db; void input; throw new Error("Live WhatsApp sending is disabled");
}
