import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { resolveWhatsAppBuyerContact } from "./resolve-whatsapp-buyer-contact";

describe("WhatsApp buyer contact resolution", () => {
  it("returns unmatched when there is no active registered buyer contact", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const db = { buyerContact: { findMany } } as unknown as PrismaClient;
    await expect(resolveWhatsAppBuyerContact(db, "+254700000001")).resolves.toEqual({ status: "unmatched" });
    expect(findMany).toHaveBeenCalledWith({
      where: { phoneE164: "+254700000001", isActive: true, buyer: { status: "ACTIVE" } },
      select: { id: true, buyerId: true },
      take: 2,
    });
  });

  it("returns matched only for exactly one active contact", async () => {
    const db = {
      buyerContact: { findMany: vi.fn().mockResolvedValue([{ id: "contact-1", buyerId: "buyer-1" }]) },
    } as unknown as PrismaClient;
    await expect(resolveWhatsAppBuyerContact(db, "+254700000001")).resolves.toEqual({
      status: "matched", buyerId: "buyer-1", contactId: "contact-1",
    });
  });

  it("fails closed when a phone number is shared by multiple active buyer contacts", async () => {
    const db = {
      buyerContact: { findMany: vi.fn().mockResolvedValue([
        { id: "contact-1", buyerId: "buyer-1" },
        { id: "contact-2", buyerId: "buyer-2" },
      ]) },
    } as unknown as PrismaClient;
    await expect(resolveWhatsAppBuyerContact(db, "+254700000001")).resolves.toEqual({ status: "ambiguous" });
  });
});
