import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { BuyerIdentityUnavailableError } from "./buyer-identity";
export interface PersistQuoteInput {
  buyerId: string; requestedLines: Array<{ productId: string; quantityMilli: number }>;
  deliveryFeeMinor: number; discountMinor: number; quoteNumber: string; idempotencyKey: string;
  actorId?: string; now?: Date; validityMinutes?: number;
}
export interface PersistedQuoteResult {
  quoteId: string; quoteNumber: string; buyerId: string; currency: "KES"; subtotalMinor: number;
  deliveryFeeMinor: number; discountMinor: number; totalMinor: number; validUntil: string; replayed: boolean;
}
/** Disabled: a caller-supplied buyer ID and price inputs are not authorization. */
export async function persistBuyerQuote(db: PrismaClient | Prisma.TransactionClient, input: PersistQuoteInput): Promise<PersistedQuoteResult> {
  void db; void input; throw new BuyerIdentityUnavailableError();
}
