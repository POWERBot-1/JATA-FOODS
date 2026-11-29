import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({ sendWhatsAppTemplate: vi.fn() }));
vi.mock("../integrations/whatsapp/cloud-api", () => ({
  normalizeWhatsAppE164: (value: string) => value.replace(/[\\s()-]/g, ""),
  sendWhatsAppTemplate: (...args: unknown[]) => mocks.sendWhatsAppTemplate(...args),
}));

import { sendConsentedWhatsAppTemplate } from "./send-consented-whatsapp-template";

describe("consented WhatsApp template delivery", () => {
  beforeEach(() => mocks.sendWhatsAppTemplate.mockReset());

  it("refuses delivery when buyer consent is absent or revoked", async () => {
    const db = {
      messagingConsent: {
        findUnique: vi.fn().mockResolvedValue({ status: "REVOKED" }),
        findMany: vi.fn().mockResolvedValue([{ status: "REVOKED" }]),
      },
    } as unknown as PrismaClient;
    await expect(sendConsentedWhatsAppTemplate(db, {
      buyerId: "buyer-1",
      to: "+254724317010",
      templateName: "order_update",
      languageCode: "en",
    })).rejects.toThrow("active, recorded buyer consent");
    expect(mocks.sendWhatsAppTemplate).not.toHaveBeenCalled();
  });

  it("checks consent against the exact buyer, channel and E.164 address before delivery", async () => {
    const findUnique = vi.fn().mockResolvedValue({ status: "GRANTED" });
    const findMany = vi.fn().mockResolvedValue([{ status: "GRANTED" }]);
    const db = { messagingConsent: { findUnique, findMany } } as unknown as PrismaClient;
    mocks.sendWhatsAppTemplate.mockResolvedValue({ providerMessageId: "wamid.test" });

    await expect(sendConsentedWhatsAppTemplate(db, {
      buyerId: "buyer-1",
      to: "+254724317010",
      templateName: "order_update",
      languageCode: "en",
    })).resolves.toEqual({ providerMessageId: "wamid.test" });

    expect(findMany).toHaveBeenCalledWith({
      where: { channel: "WHATSAPP", address: "+254724317010" },
      select: { status: true },
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: {
        buyerId_channel_address: {
          buyerId: "buyer-1",
          channel: "WHATSAPP",
          address: "+254724317010",
        },
      },
      select: { status: true },
    });
    expect(mocks.sendWhatsAppTemplate).toHaveBeenCalledTimes(1);
  });
});
