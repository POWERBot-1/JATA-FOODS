import type { PrismaClient } from "@/generated/prisma/client";
export class WhatsAppHandoffAuthorizationError extends Error {
  constructor() { super("WhatsApp automation is unavailable"); this.name = "WhatsAppHandoffAuthorizationError"; }
}
/** Disabled: staff ID and MFA enrollment alone are not an authenticated session. */
export async function resolveWhatsAppHandoff(db: PrismaClient, input: { senderE164: string; actorStaffUserId: string; now?: Date }): Promise<{ conversationId: string; state: "AUTOMATED" }> {
  void db; void input; throw new WhatsAppHandoffAuthorizationError();
}
