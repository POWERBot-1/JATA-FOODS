import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  assertBuyerAuthorizationFresh,
  lockBuyerAuthorization,
} from "./buyer-authorization-transaction";

export class BuyerOrderAccessError extends Error {
  constructor(readonly code: "NOT_FOUND" | "UNAVAILABLE") {
    super("Buyer order is unavailable");
    this.name = "BuyerOrderAccessError";
  }
}

const orderSelect = {
  orderNumber: true,
  status: true,
  currency: true,
  subtotal: true,
  deliveryFee: true,
  discountTotal: true,
  total: true,
  confirmedAt: true,
  createdAt: true,
  updatedAt: true,
  lines: {
    orderBy: { id: "asc" },
    select: {
      productId: true,
      quantity: true,
      unitPrice: true,
      lineTotal: true,
      fulfilmentMode: true,
      product: { select: { name: true, sku: true, baseUnit: true } },
    },
  },
  deliveries: {
    orderBy: { createdAt: "asc" },
    select: { status: true, trackingReference: true, dispatchedAt: true },
  },
} satisfies Prisma.CustomerOrderSelect;

type OrderRow = Prisma.CustomerOrderGetPayload<{ select: typeof orderSelect }>;

function mapOrder(order: OrderRow) {
  return {
    orderNumber: order.orderNumber,
    status: order.status,
    currency: order.currency,
    subtotal: order.subtotal.toFixed(2),
    deliveryFee: order.deliveryFee.toFixed(2),
    discountTotal: order.discountTotal.toFixed(2),
    total: order.total.toFixed(2),
    confirmedAt: order.confirmedAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    lines: order.lines.map((line) => ({
      productId: line.productId,
      productName: line.product.name,
      productSku: line.product.sku,
      baseUnit: line.product.baseUnit,
      quantity: line.quantity.toString(),
      unitPrice: line.unitPrice.toFixed(2),
      lineTotal: line.lineTotal.toFixed(2),
      fulfilmentMode: line.fulfilmentMode,
    })),
    deliveries: order.deliveries.map((delivery) => ({
      status: delivery.status,
      trackingReference: delivery.trackingReference,
      dispatchedAt: delivery.dispatchedAt?.toISOString() ?? null,
    })),
  };
}

function validateOrderNumber(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z0-9-]{4,64}$/.test(value)) throw new BuyerOrderAccessError("NOT_FOUND");
  return value;
}

export async function getBuyerOrdersForLockedScope(
  tx: Prisma.TransactionClient,
  buyerId: string,
  orderNumber?: string,
) {
  if (orderNumber) {
    const order = await tx.customerOrder.findFirst({
      where: { buyerId, orderNumber: validateOrderNumber(orderNumber) },
      select: orderSelect,
    });
    if (!order) throw new BuyerOrderAccessError("NOT_FOUND");
    return mapOrder(order);
  }
  const orders = await tx.customerOrder.findMany({
    where: { buyerId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 25,
    select: orderSelect,
  });
  return orders.map(mapOrder);
}

/** Authenticated website buyer order tracking. */
export async function getBuyerOrders(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
  orderNumber?: string,
) {
  if (!tenantId?.trim() || tenantId.length > 128) throw new BuyerOrderAccessError("UNAVAILABLE");
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "ORDER_READ");
    const result = await getBuyerOrdersForLockedScope(tx, authorization.tenant.buyerId, orderNumber);
    await assertBuyerAuthorizationFresh(tx, authorization);
    return result;
  });
}
