import { expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { resolveWhatsAppHandoff, WhatsAppHandoffAuthorizationError } from "./resolve-whatsapp-handoff";
it("does not resume automation from an unverified staff ID, or access the DB", async () => {
  const transaction = vi.fn();
  const db = { $transaction: transaction } as unknown as PrismaClient;
  await expect(resolveWhatsAppHandoff(db, { senderE164: "+254700000001", actorStaffUserId: "staff-1" })).rejects.toBeInstanceOf(WhatsAppHandoffAuthorizationError);
  expect(transaction).not.toHaveBeenCalled();
});
