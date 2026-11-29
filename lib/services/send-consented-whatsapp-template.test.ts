import { expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { sendConsentedWhatsAppTemplate } from "./send-consented-whatsapp-template";
it("cannot send even when caller asserts a buyer, consent, or a configured provider", async () => {
  const findUnique = vi.fn(), findMany = vi.fn(), fetch = vi.spyOn(globalThis, "fetch");
  const db = { messagingConsent: { findUnique, findMany } } as unknown as PrismaClient;
  try {
    await expect(sendConsentedWhatsAppTemplate(db, { buyerId: "buyer-1", to: "+254700000000", templateName: "order_update", languageCode: "en" })).rejects.toThrow("Live WhatsApp sending is disabled");
    expect(findUnique).not.toHaveBeenCalled(); expect(findMany).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
