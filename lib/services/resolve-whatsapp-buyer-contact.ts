import type { PrismaClient } from "@/generated/prisma/client";
import { normalizeWhatsAppE164 } from "../integrations/whatsapp/cloud-api";

export type WhatsAppBuyerResolution =
  | { status: "matched"; buyerId: string; contactId: string }
  | { status: "unmatched" | "ambiguous" };

/**
 * Resolve only a single active buyer contact. Shared phone numbers and
 * inactive/unregistered senders remain unlinked for staff-assisted review.
 */
export async function resolveWhatsAppBuyerContact(
  db: PrismaClient,
  from: string,
): Promise<WhatsAppBuyerResolution> {
  const address = normalizeWhatsAppE164(from);
  const contacts = await db.buyerContact.findMany({
    where: {
      phoneE164: address,
      isActive: true,
      buyer: { status: "ACTIVE" },
    },
    select: { id: true, buyerId: true },
    take: 2,
  });
  if (contacts.length === 0) return { status: "unmatched" };
  if (contacts.length !== 1) return { status: "ambiguous" };
  return {
    status: "matched",
    buyerId: contacts[0].buyerId,
    contactId: contacts[0].id,
  };
}
