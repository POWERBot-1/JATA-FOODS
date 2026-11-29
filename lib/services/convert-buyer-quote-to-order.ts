import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { BuyerIdentityUnavailableError } from "./buyer-identity";
export interface ConvertAcceptedQuoteInput {
  buyerId: string; quoteId: string; deliverySiteId: string; orderNumber: string;
  idempotencyKey: string; buyerPoNumber?: string; now?: Date;
}
export interface ConvertedBuyerOrder {
  orderId: string; orderNumber: string; quoteId: string; buyerId: string; status: "PENDING_APPROVAL";
  total: string; currency: "KES"; fulfilment: Array<{ productId: string; mode: "JATA_STOCK" | "SUPPLIER_DIRECT" }>; replayed: boolean;
}
/** Disabled: a quote ID and buyer ID do not prove buyer authority. No order is created. */
export async function convertAcceptedQuoteToOrder(db: PrismaClient | Prisma.TransactionClient, input: ConvertAcceptedQuoteInput): Promise<ConvertedBuyerOrder> {
  void db; void input; throw new BuyerIdentityUnavailableError();
}
