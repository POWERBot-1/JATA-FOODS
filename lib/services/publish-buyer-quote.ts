import type { PrismaClient } from "@/generated/prisma/client";
export class QuotePublicationRejectedError extends Error {
  constructor() { super("Quote publication is unavailable"); this.name = "QuotePublicationRejectedError"; }
}
/** Disabled: a staff ID and enrolled MFA are not a verified session or tenant grant. */
export async function publishBuyerQuote(db: PrismaClient, input: { quoteId: string; actorStaffUserId: string; now?: Date }): Promise<{ quoteId: string; status: "SENT"; validUntil: Date }> {
  void db; void input; throw new QuotePublicationRejectedError();
}
