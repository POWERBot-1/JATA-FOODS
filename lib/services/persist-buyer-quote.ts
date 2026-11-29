import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { buildQuoteDraft, QuoteValidationError } from "../domain/quotes";

type TransactionClient = Prisma.TransactionClient;

export interface PersistQuoteInput {
  buyerId: string;
  requestedLines: Array<{ productId: string; quantityMilli: number }>;
  deliveryFeeMinor: number;
  discountMinor: number;
  quoteNumber: string;
  idempotencyKey: string;
  actorId?: string;
  now?: Date;
  validityMinutes?: number;
}

export interface PersistedQuoteResult {
  quoteId: string;
  quoteNumber: string;
  buyerId: string;
  currency: "KES";
  subtotalMinor: number;
  deliveryFeeMinor: number;
  discountMinor: number;
  totalMinor: number;
  validUntil: string;
  replayed: boolean;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key was already used with a different request");
    this.name = "IdempotencyConflictError";
  }
}

function decimalToScaledInteger(value: Prisma.Decimal | string | number, scale: number): number {
  const decimal = new Prisma.Decimal(value);
  const scaled = decimal.mul(scale);
  if (!scaled.isInteger()) throw new QuoteValidationError("Stored catalogue value has unsupported precision");
  const result = Number(scaled.toFixed(0));
  if (!Number.isSafeInteger(result)) throw new QuoteValidationError("Stored catalogue value exceeds safe integer range");
  return result;
}

function minorToDecimal(value: number): Prisma.Decimal {
  if (!Number.isSafeInteger(value) || value < 0) throw new QuoteValidationError("Invalid monetary amount");
  return new Prisma.Decimal(value).div(100).toDecimalPlaces(2);
}

function resultFromJson(value: Prisma.JsonValue): PersistedQuoteResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored idempotency response is invalid");
  }
  const record = value as Record<string, Prisma.JsonValue>;
  return {
    quoteId: String(record.quoteId),
    quoteNumber: String(record.quoteNumber),
    buyerId: String(record.buyerId),
    currency: "KES",
    subtotalMinor: Number(record.subtotalMinor),
    deliveryFeeMinor: Number(record.deliveryFeeMinor),
    discountMinor: Number(record.discountMinor),
    totalMinor: Number(record.totalMinor),
    validUntil: String(record.validUntil),
    replayed: true,
  };
}

export async function persistBuyerQuote(
  db: PrismaClient | Prisma.TransactionClient,
  input: PersistQuoteInput,
): Promise<PersistedQuoteResult> {
  const now = input.now ?? new Date();
  const validityMinutes = input.validityMinutes ?? 30;
  if (!input.idempotencyKey.trim() || !input.quoteNumber.trim()) {
    throw new QuoteValidationError("Quote number and idempotency key are required");
  }

  const requestHash = createHash("sha256").update(JSON.stringify({
    buyerId: input.buyerId,
    requestedLines: input.requestedLines,
    deliveryFeeMinor: input.deliveryFeeMinor,
    discountMinor: input.discountMinor,
    quoteNumber: input.quoteNumber,
    validityMinutes,
  })).digest("hex");

  const scope = `buyer-quote:${input.buyerId}`;
  const existing = await db.idempotencyRecord.findUnique({
    where: { scope_key: { scope, key: input.idempotencyKey } },
  });
  if (existing) {
    if (existing.requestHash !== requestHash) throw new IdempotencyConflictError();
    if (!existing.response) throw new Error("Matching quote request is still processing; retry shortly");
    return resultFromJson(existing.response);
  }

  const isTransactionClient = !("$transaction" in db);
  for (let attempt = 0; attempt < (isTransactionClient ? 1 : 3); attempt += 1) {
    try {
      const execute = async (tx: TransactionClient) => {
      await tx.idempotencyRecord.create({
        data: { scope, key: input.idempotencyKey, requestHash },
      });

      const buyer = await tx.buyer.findUnique({
        where: { id: input.buyerId },
        select: { id: true, status: true },
      });
      if (!buyer) throw new QuoteValidationError("Buyer account was not found");

      const requestedProductIds = [...new Set(input.requestedLines.map((line) => line.productId))];
      const products = await tx.product.findMany({
        where: { id: { in: requestedProductIds } },
        select: {
          id: true,
          name: true,
          status: true,
          prices: {
            where: {
              isActive: true,
              currency: "KES",
              validFrom: { lte: now },
              OR: [{ validUntil: null }, { validUntil: { gt: now } }],
              AND: [{ OR: [{ buyerId: input.buyerId }, { buyerId: null }] }],
            },
            select: {
              buyerId: true,
              unitPrice: true,
              minimumQty: true,
              currency: true,
              validFrom: true,
              validUntil: true,
              isActive: true,
            },
          },
        },
      });

      const offers = products.flatMap((product) => product.prices.map((price) => ({
        productId: product.id,
        productName: product.name,
        productStatus: product.status,
        buyerId: price.buyerId,
        unitPriceMinor: decimalToScaledInteger(price.unitPrice, 100),
        currency: price.currency,
        minimumQtyMilli: decimalToScaledInteger(price.minimumQty, 1000),
        validFrom: price.validFrom,
        validUntil: price.validUntil,
        active: price.isActive,
      })));

      const draft = buildQuoteDraft({
        buyer,
        offers,
        requestedLines: input.requestedLines,
        deliveryFeeMinor: input.deliveryFeeMinor,
        discountMinor: input.discountMinor,
        now,
        quoteValidityMinutes: validityMinutes,
      });

      const quote = await tx.quote.create({
        data: {
          quoteNumber: input.quoteNumber,
          buyerId: buyer.id,
          currency: "KES",
          subtotal: minorToDecimal(draft.subtotalMinor),
          deliveryFee: minorToDecimal(draft.deliveryFeeMinor),
          discountTotal: minorToDecimal(draft.discountMinor),
          total: minorToDecimal(draft.totalMinor),
          validUntil: draft.validUntil,
          lines: {
            create: draft.lines.map((line) => ({
              productId: line.productId,
              quantity: new Prisma.Decimal(line.quantityMilli).div(1000).toDecimalPlaces(3),
              unitPrice: minorToDecimal(line.unitPriceMinor),
              lineTotal: minorToDecimal(line.lineTotalMinor),
            })),
          },
        },
        select: { id: true, quoteNumber: true },
      });

      await tx.auditEvent.create({
        data: {
          actorId: input.actorId ?? null,
          action: "BUYER_QUOTE_CREATED",
          entityType: "Quote",
          entityId: quote.id,
          metadata: {
            buyerId: buyer.id,
            lineCount: draft.lines.length,
            totalMinor: draft.totalMinor,
            currency: "KES",
          },
        },
      });

      const result: PersistedQuoteResult = {
        quoteId: quote.id,
        quoteNumber: quote.quoteNumber,
        buyerId: buyer.id,
        currency: "KES",
        subtotalMinor: draft.subtotalMinor,
        deliveryFeeMinor: draft.deliveryFeeMinor,
        discountMinor: draft.discountMinor,
        totalMinor: draft.totalMinor,
        validUntil: draft.validUntil.toISOString(),
        replayed: false,
      };
      await tx.idempotencyRecord.update({
        where: { scope_key: { scope, key: input.idempotencyKey } },
        data: { response: {
          quoteId: result.quoteId,
          quoteNumber: result.quoteNumber,
          buyerId: result.buyerId,
          subtotalMinor: result.subtotalMinor,
          deliveryFeeMinor: result.deliveryFeeMinor,
          discountMinor: result.discountMinor,
          totalMinor: result.totalMinor,
          validUntil: result.validUntil,
        } },
      });
      return result;
      };
      return isTransactionClient
        ? await execute(db as TransactionClient)
        : await (db as PrismaClient).$transaction(execute, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && !isTransactionClient && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && !isTransactionClient) {
      const raced = await db.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: input.idempotencyKey } },
      });
      if (raced?.requestHash === requestHash && raced.response) return resultFromJson(raced.response);
        if (raced && raced.requestHash !== requestHash) throw new IdempotencyConflictError();
      }
      throw error;
    }
  }
  throw new Error("Buyer quote transaction retry limit exceeded");
}
