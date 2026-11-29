import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";

export interface ConvertAcceptedQuoteInput {
  buyerId: string;
  quoteId: string;
  deliverySiteId: string;
  orderNumber: string;
  idempotencyKey: string;
  buyerPoNumber?: string;
  now?: Date;
}

export interface ConvertedBuyerOrder {
  orderId: string;
  orderNumber: string;
  quoteId: string;
  buyerId: string;
  status: "PENDING_APPROVAL";
  total: string;
  currency: "KES";
  fulfilment: Array<{ productId: string; mode: "JATA_STOCK" | "SUPPLIER_DIRECT" }>;
  replayed: boolean;
}

export class BuyerOrderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuyerOrderValidationError";
  }
}

export class BuyerOrderIdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key was already used with a different order request");
    this.name = "BuyerOrderIdempotencyConflictError";
  }
}

function parseStoredResult(value: Prisma.JsonValue): ConvertedBuyerOrder {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored order idempotency response is invalid");
  }
  const data = value as Record<string, Prisma.JsonValue>;
  if (!Array.isArray(data.fulfilment)) throw new Error("Stored order fulfilment data is invalid");
  return {
    orderId: String(data.orderId),
    orderNumber: String(data.orderNumber),
    quoteId: String(data.quoteId),
    buyerId: String(data.buyerId),
    status: "PENDING_APPROVAL",
    total: String(data.total),
    currency: "KES",
    fulfilment: data.fulfilment.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Stored fulfilment item is invalid");
      }
      const row = item as Record<string, Prisma.JsonValue>;
      const mode = String(row.mode);
      if (mode !== "JATA_STOCK" && mode !== "SUPPLIER_DIRECT") {
        throw new Error("Stored fulfilment mode is invalid");
      }
      return { productId: String(row.productId), mode };
    }),
    replayed: true,
  };
}

/**
 * Buyer acceptance converts a sent, unexpired quote into an order awaiting
 * internal operations approval. It does not reserve stock, issue a supplier
 * PO, create a payment, or dispatch a delivery.
 *
 * Fulfilment is classified from current stock or approved supplier availability
 * for the operations queue. Supplier capacity is not represented in the
 * current schema, so supplier-direct classification is not a stock promise.
 */
export async function convertAcceptedQuoteToOrder(
  db: PrismaClient | Prisma.TransactionClient,
  input: ConvertAcceptedQuoteInput,
): Promise<ConvertedBuyerOrder> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new BuyerOrderValidationError("Invalid order timestamp");
  if (!input.buyerId.trim() || !input.quoteId.trim() || !input.deliverySiteId.trim()) {
    throw new BuyerOrderValidationError("Buyer, quote and delivery site are required");
  }
  if (!input.orderNumber.trim() || input.orderNumber.length > 64) {
    throw new BuyerOrderValidationError("A valid server-generated order number is required");
  }
  if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 128) {
    throw new BuyerOrderValidationError("A valid idempotency key is required");
  }
  if (input.buyerPoNumber && input.buyerPoNumber.length > 80) {
    throw new BuyerOrderValidationError("Buyer PO reference is too long");
  }

  const isTransactionClient = !("$transaction" in db);
  const scope = `buyer-order:${input.buyerId}`;
  const requestHash = createHash("sha256").update(JSON.stringify({
    buyerId: input.buyerId,
    quoteId: input.quoteId,
    deliverySiteId: input.deliverySiteId,
    orderNumber: input.orderNumber,
    buyerPoNumber: input.buyerPoNumber ?? null,
  })).digest("hex");

  const existing = await db.idempotencyRecord.findUnique({
    where: { scope_key: { scope, key: input.idempotencyKey } },
  });
  if (existing) {
    if (existing.requestHash !== requestHash) throw new BuyerOrderIdempotencyConflictError();
    if (!existing.response) throw new Error("Matching order request is still processing; retry shortly");
    return parseStoredResult(existing.response);
  }

  const execute = async (tx: Prisma.TransactionClient) => {
      await tx.idempotencyRecord.create({
        data: { scope, key: input.idempotencyKey, requestHash },
      });

      const buyer = await tx.buyer.findUnique({
        where: { id: input.buyerId },
        select: { id: true, status: true },
      });
      if (!buyer || buyer.status !== "ACTIVE") {
        throw new BuyerOrderValidationError("An active buyer account is required");
      }

      const site = await tx.deliverySite.findFirst({
        where: { id: input.deliverySiteId, buyerId: buyer.id, isActive: true },
        select: { id: true },
      });
      if (!site) throw new BuyerOrderValidationError("Active delivery site does not belong to this buyer");

      const quote = await tx.quote.findFirst({
        where: {
          id: input.quoteId,
          buyerId: buyer.id,
          status: "SENT",
          OR: [{ validUntil: null }, { validUntil: { gt: now } }],
        },
        include: {
          lines: {
            include: { product: { select: { id: true, status: true } } },
          },
        },
      });
      if (!quote || quote.lines.length === 0) {
        throw new BuyerOrderValidationError("Quote is unavailable, expired, already used or has no lines");
      }

      const fulfilment: ConvertedBuyerOrder["fulfilment"] = [];
      const orderLines: Array<{
        productId: string;
        quantity: Prisma.Decimal;
        unitPrice: Prisma.Decimal;
        lineTotal: Prisma.Decimal;
        fulfilmentMode: "JATA_STOCK" | "SUPPLIER_DIRECT";
        specification: string | null;
      }> = [];

      for (const line of quote.lines) {
        if (line.product.status !== "ACTIVE") {
          throw new BuyerOrderValidationError("A quoted product is no longer active");
        }
        const stock = await tx.stockLot.aggregate({
          where: {
            productId: line.productId,
            status: "AVAILABLE",
            quantityAvailable: { gt: 0 },
            OR: [{ expiryAt: null }, { expiryAt: { gt: now } }],
            location: { isActive: true },
          },
          _sum: { quantityAvailable: true },
        });
        const stockQty = stock._sum.quantityAvailable ?? new Prisma.Decimal(0);
        let mode: "JATA_STOCK" | "SUPPLIER_DIRECT";
        if (stockQty.gte(line.quantity)) {
          mode = "JATA_STOCK";
        } else {
          const supplierOffer = await tx.supplierProduct.findFirst({
            where: {
              productId: line.productId,
              available: true,
              OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }],
              supplier: { status: "APPROVED" },
            },
            select: { id: true },
          });
          if (!supplierOffer) {
            throw new BuyerOrderValidationError("A quoted product has no eligible fulfilment source; request a revised quote");
          }
          mode = "SUPPLIER_DIRECT";
        }
        fulfilment.push({ productId: line.productId, mode });
        orderLines.push({
          productId: line.productId,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
          fulfilmentMode: mode,
          specification: line.specification,
        });
      }

      const order = await tx.customerOrder.create({
        data: {
          orderNumber: input.orderNumber,
          buyerId: buyer.id,
          deliverySiteId: site.id,
          status: "PENDING_APPROVAL",
          currency: quote.currency,
          subtotal: quote.subtotal,
          deliveryFee: quote.deliveryFee,
          discountTotal: quote.discountTotal,
          total: quote.total,
          buyerPoNumber: input.buyerPoNumber?.trim() || null,
          lines: { create: orderLines },
        },
        select: { id: true, orderNumber: true, total: true, currency: true },
      });

      const transitioned = await tx.quote.updateMany({
        where: { id: quote.id, buyerId: buyer.id, status: "SENT" },
        data: { status: "CONVERTED" },
      });
      if (transitioned.count !== 1) {
        throw new BuyerOrderValidationError("Quote was accepted by another request; refresh the order status");
      }

      await tx.auditEvent.create({
        data: {
          actorId: null,
          action: "BUYER_QUOTE_CONVERTED_TO_ORDER",
          entityType: "CustomerOrder",
          entityId: order.id,
          metadata: {
            buyerId: buyer.id,
            quoteId: quote.id,
            lineCount: orderLines.length,
            total: order.total.toString(),
            currency: order.currency,
            status: "PENDING_APPROVAL",
          },
          createdAt: now,
        },
      });

      const result: ConvertedBuyerOrder = {
        orderId: order.id,
        orderNumber: order.orderNumber,
        quoteId: quote.id,
        buyerId: buyer.id,
        status: "PENDING_APPROVAL",
        total: order.total.toString(),
        currency: "KES",
        fulfilment,
        replayed: false,
      };
      await tx.idempotencyRecord.update({
        where: { scope_key: { scope, key: input.idempotencyKey } },
        data: { response: {
          orderId: result.orderId,
          orderNumber: result.orderNumber,
          quoteId: result.quoteId,
          buyerId: result.buyerId,
          total: result.total,
          fulfilment: result.fulfilment,
        } },
      });
      return result;
    };

  for (let attempt = 0; attempt < (isTransactionClient ? 1 : 3); attempt += 1) {
    try {
      return isTransactionClient
        ? await execute(db as Prisma.TransactionClient)
        : await (db as PrismaClient).$transaction(execute, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2034" && !isTransactionClient && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && !isTransactionClient) {
      const raced = await db.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: input.idempotencyKey } },
      });
      if (raced?.requestHash === requestHash && raced.response) return parseStoredResult(raced.response);
      if (raced && raced.requestHash !== requestHash) throw new BuyerOrderIdempotencyConflictError();
    }
      throw error;
    }
  }
  throw new Error("Order conversion could not complete after serializable transaction retries");
}
