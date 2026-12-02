import { createHash } from "node:crypto";
import { Prisma, PrismaClient, type OrderStatus } from "@/generated/prisma/client";
import { assertBuyerAuthorizationFresh, lockBuyerAuthorization } from "./buyer-authorization-transaction";
import { listBuyerMarketplaceProductsForLockedScope } from "./marketplace-catalogue";
import { listActiveBuyerDeliverySitesForLockedScope } from "./customer-buyer-delivery-sites";

/**
 * Shared buyer order submission used by the website (bearer session) and the
 * linked WhatsApp channel. The caller must already hold the locked buyer
 * authority (session/principal, tenant/buyer, membership with ORDER_SUBMIT).
 *
 * Nothing here trusts channel input: prices, totals, fulfilment mode and buyer
 * scope are all recomputed from the database inside the caller's transaction.
 * No payment, stock reservation/decrement, supplier procurement, dispatch or
 * outbound message is performed. A submitted order is PENDING_APPROVAL only.
 */
export const ORDER_SUBMISSION_IDEMPOTENCY_SCOPE = "buyer.order.submit.v1";
export const MAX_ORDER_LINES = 40;
const MAX_TOTAL = new Prisma.Decimal("9999999999.99");

export type OrderSubmissionFailure =
  | "CART_EMPTY" | "CART_STALE" | "SITE_UNAVAILABLE" | "SITE_SELECTION_REQUIRED"
  | "PRODUCT_UNAVAILABLE" | "QUANTITY_INVALID" | "TOO_MANY_LINES" | "TOTAL_INVALID"
  | "CONFIRMATION_MISMATCH" | "IDEMPOTENCY_CONFLICT" | "INVALID_INPUT";

/** Business refusals. Always thrown BEFORE any write in this module. */
export class BuyerOrderSubmissionError extends Error {
  constructor(readonly code: OrderSubmissionFailure) {
    super(`Order submission refused: ${code}`);
    this.name = "BuyerOrderSubmissionError";
  }
}

export type OrderScope = { tenantId: string; buyerId: string; principalId: string; membershipId: string; now: Date };

export type OrderReview = {
  cartId: string;
  cartVersion: number;
  site: { id: string; label: string; number: number };
  currency: "KES";
  lines: Array<{ productId: string; sku: string; name: string; baseUnit: string; quantity: string;
    unitPrice: string; lineTotal: string; fulfilmentMode: "JATA_STOCK" | "SUPPLIER_DIRECT" }>;
  subtotal: string; deliveryFee: string; discountTotal: string; total: string;
  confirmationCode: string;
};

export type SubmittedOrder = {
  orderId: string; orderNumber: string; status: OrderStatus; currency: "KES"; total: string; replayed: boolean;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function lockActiveCart(tx: Prisma.TransactionClient, scope: OrderScope, lock: boolean) {
  const cart = await tx.buyerCart.findFirst({
    where: { tenantId: scope.tenantId, buyerId: scope.buyerId, principalId: scope.principalId,
      membershipId: scope.membershipId, status: "ACTIVE" },
    select: { id: true },
  });
  if (!cart) throw new BuyerOrderSubmissionError("CART_EMPTY");
  if (lock) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "BuyerCart" WHERE id = ${cart.id} AND status = 'ACTIVE' FOR UPDATE`;
    if (!rows[0]) throw new BuyerOrderSubmissionError("CART_EMPTY");
  }
  const full = await tx.buyerCart.findFirst({
    where: { id: cart.id },
    select: { id: true, version: true, lines: { orderBy: { id: "asc" }, select: { productId: true, quantity: true } } },
  });
  if (!full || full.lines.length === 0) throw new BuyerOrderSubmissionError("CART_EMPTY");
  if (full.lines.length > MAX_ORDER_LINES) throw new BuyerOrderSubmissionError("TOO_MANY_LINES");
  return full;
}

/** Deterministic, 1-based site number resolution. Never accepts a caller site ID from a channel. */
async function resolveSite(tx: Prisma.TransactionClient, buyerId: string, siteNumber: number | null) {
  const sites = await listActiveBuyerDeliverySitesForLockedScope(tx, buyerId);
  if (sites.length === 0) throw new BuyerOrderSubmissionError("SITE_UNAVAILABLE");
  if (siteNumber === null) {
    if (sites.length !== 1) throw new BuyerOrderSubmissionError("SITE_SELECTION_REQUIRED");
    return { ...sites[0], number: 1 };
  }
  if (!Number.isSafeInteger(siteNumber) || siteNumber < 1 || siteNumber > sites.length) throw new BuyerOrderSubmissionError("SITE_UNAVAILABLE");
  return { ...sites[siteNumber - 1], number: siteNumber };
}

export async function listOrderSitesForLockedScope(tx: Prisma.TransactionClient, buyerId: string) {
  const sites = await listActiveBuyerDeliverySitesForLockedScope(tx, buyerId);
  return sites.map((site, index) => ({ number: index + 1, label: site.label, county: site.county, locality: site.locality }));
}

async function buildReview(
  tx: Prisma.TransactionClient,
  scope: OrderScope,
  cart: { id: string; version: number; lines: Array<{ productId: string; quantity: Prisma.Decimal }> },
  site: { id: string; label: string; number: number },
): Promise<OrderReview> {
  const ids = [...new Set(cart.lines.map((line) => line.productId))];
  // Published, buyer-scoped catalogue is the ONLY source of price and availability.
  const catalogue = await listBuyerMarketplaceProductsForLockedScope(
    tx, { buyerId: scope.buyerId, now: scope.now }, { productIds: ids, pageSize: 40 },
  );
  const byId = new Map(catalogue.items.map((item) => [item.id, item]));
  const lots = await tx.stockLot.groupBy({
    by: ["productId"],
    where: { productId: { in: ids }, stockOwnerType: "JATA", status: "AVAILABLE", quantityAvailable: { gt: 0 },
      location: { isActive: true }, OR: [{ expiryAt: null }, { expiryAt: { gt: scope.now } }] },
    _sum: { quantityAvailable: true },
  });
  const stock = new Map(lots.map((row) => [row.productId, row._sum.quantityAvailable ?? new Prisma.Decimal(0)]));
  let subtotal = new Prisma.Decimal(0);
  const lines: OrderReview["lines"] = [];
  for (const line of cart.lines) {
    const item = byId.get(line.productId);
    if (!item || item.price.currency !== "KES") throw new BuyerOrderSubmissionError("PRODUCT_UNAVAILABLE");
    const quantity = new Prisma.Decimal(line.quantity);
    if (!quantity.gt(0) || quantity.gt("999999999.999") || quantity.decimalPlaces() > 3) throw new BuyerOrderSubmissionError("QUANTITY_INVALID");
    if (quantity.lt(item.price.minimumQty)) throw new BuyerOrderSubmissionError("QUANTITY_INVALID");
    const hasSupplier = item.fulfilmentSources.some((source) => source.type === "APPROVED_SUPPLIER");
    const jataCovers = (stock.get(line.productId) ?? new Prisma.Decimal(0)).gte(quantity);
    if (!jataCovers && !hasSupplier) throw new BuyerOrderSubmissionError("PRODUCT_UNAVAILABLE");
    const unitPrice = new Prisma.Decimal(item.price.unitPrice);
    const lineTotal = quantity.mul(unitPrice).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    subtotal = subtotal.add(lineTotal);
    lines.push({
      productId: item.id, sku: item.sku, name: item.name, baseUnit: item.baseUnit,
      quantity: quantity.toFixed(3), unitPrice: unitPrice.toFixed(2), lineTotal: lineTotal.toFixed(2),
      fulfilmentMode: jataCovers ? "JATA_STOCK" : "SUPPLIER_DIRECT",
    });
  }
  // No delivery fee/discount schedule exists yet; both are server-fixed at zero.
  const total = subtotal;
  if (!total.gt(0) || total.gt(MAX_TOTAL)) throw new BuyerOrderSubmissionError("TOTAL_INVALID");
  const confirmationCode = sha([
    "jata.order.confirm.v1", cart.id, cart.version, site.id, total.toFixed(2),
    ...lines.map((l) => `${l.productId}:${l.quantity}:${l.unitPrice}:${l.fulfilmentMode}`),
  ].join("|")).slice(0, 8).toUpperCase();
  return { cartId: cart.id, cartVersion: cart.version, site, currency: "KES", lines,
    subtotal: subtotal.toFixed(2), deliveryFee: "0.00", discountTotal: "0.00", total: total.toFixed(2), confirmationCode };
}

/** Read-only server-side review of the buyer's cart; writes nothing. */
export async function reviewBuyerCartOrderForLockedScope(
  tx: Prisma.TransactionClient,
  scope: OrderScope,
  input: { siteNumber: number | null },
): Promise<OrderReview> {
  const cart = await lockActiveCart(tx, scope, false);
  const site = await resolveSite(tx, scope.buyerId, input.siteNumber);
  return buildReview(tx, scope, cart, site);
}

function orderNumberFor(prefix: string, idemKey: string) {
  return `JAT-${prefix}-${idemKey.slice(0, 12).toUpperCase()}`;
}

export type SubmitInput = {
  channel: "WEBSITE" | "WHATSAPP";
  /** Stable per-request key: provider message ID (WhatsApp) or client-generated key (website). */
  requestKey: string;
  siteNumber: number | null;
  /** Server-issued code from review; binds site, cart version, lines and total. */
  confirmationCode: string;
};

/**
 * Submit the locked buyer's active cart as a PENDING_APPROVAL order. Must run
 * in the caller's transaction after the buyer authority and (for WhatsApp) the
 * address lock and consent checks. All refusals precede the first write; any
 * later failure propagates so the caller's transaction rolls back completely.
 */
export async function submitBuyerCartOrderForLockedScope(
  tx: Prisma.TransactionClient,
  scope: OrderScope,
  input: SubmitInput,
): Promise<SubmittedOrder> {
  if (typeof input.requestKey !== "string" || input.requestKey.length < 8 || input.requestKey.length > 256) throw new BuyerOrderSubmissionError("INVALID_INPUT");
  if (!/^[A-F0-9]{8}$/.test(input.confirmationCode)) throw new BuyerOrderSubmissionError("CONFIRMATION_MISMATCH");
  // Key is namespaced by tenant and principal so keys never collide or leak across tenants.
  const key = sha([input.channel, scope.tenantId, scope.principalId, input.requestKey].join("\0"));
  const requestHash = sha([scope.tenantId, scope.principalId, scope.buyerId, input.siteNumber ?? "-", input.confirmationCode].join("\0"));

  const existing = await tx.idempotencyRecord.findUnique({ where: { scope_key: { scope: ORDER_SUBMISSION_IDEMPOTENCY_SCOPE, key } } });
  if (existing) {
    if (existing.requestHash !== requestHash) throw new BuyerOrderSubmissionError("IDEMPOTENCY_CONFLICT");
    const stored = existing.response as { orderId?: string } | null;
    const order = stored?.orderId
      ? await tx.customerOrder.findFirst({ where: { id: stored.orderId, buyerId: scope.buyerId }, select: { id: true, orderNumber: true, status: true, currency: true, total: true } })
      : null;
    if (!order) throw new BuyerOrderSubmissionError("IDEMPOTENCY_CONFLICT");
    return { orderId: order.id, orderNumber: order.orderNumber, status: order.status, currency: order.currency as "KES", total: order.total.toFixed(2), replayed: true };
  }

  const cart = await lockActiveCart(tx, scope, true);
  const site = await resolveSite(tx, scope.buyerId, input.siteNumber);
  const review = await buildReview(tx, scope, cart, site);
  if (review.confirmationCode !== input.confirmationCode) throw new BuyerOrderSubmissionError("CONFIRMATION_MISMATCH");

  // ---- writes begin; failures below propagate and roll back the whole transaction ----
  await tx.idempotencyRecord.create({ data: { scope: ORDER_SUBMISSION_IDEMPOTENCY_SCOPE, key, requestHash } });
  const order = await tx.customerOrder.create({
    data: {
      orderNumber: orderNumberFor(input.channel === "WHATSAPP" ? "W" : "S", key),
      buyerId: scope.buyerId, deliverySiteId: site.id, status: "PENDING_APPROVAL", currency: "KES",
      subtotal: review.subtotal, deliveryFee: review.deliveryFee, discountTotal: review.discountTotal, total: review.total,
      lines: { create: review.lines.map((line) => ({
        productId: line.productId, quantity: line.quantity, unitPrice: line.unitPrice,
        lineTotal: line.lineTotal, fulfilmentMode: line.fulfilmentMode,
      })) },
    },
    select: { id: true, orderNumber: true },
  });
  // The cart row stays ACTIVE (unique [tenantId, principalId, status] forbids a second CHECKED_OUT
  // cart); it is emptied and versioned so the same cart can never be submitted twice.
  const bumped = await tx.buyerCart.updateMany({ where: { id: cart.id, version: cart.version, status: "ACTIVE" }, data: { version: { increment: 1 } } });
  if (bumped.count !== 1) throw new Error("ORDER_CART_VERSION_CONFLICT_ROLLBACK");
  await tx.buyerCartLine.deleteMany({ where: { cartId: cart.id } });
  await tx.idempotencyRecord.update({
    where: { scope_key: { scope: ORDER_SUBMISSION_IDEMPOTENCY_SCOPE, key } },
    data: { response: { orderId: order.id, orderNumber: order.orderNumber } },
  });
  await tx.auditEvent.create({ data: {
    action: "BUYER_ORDER_SUBMITTED", entityType: "CustomerOrder", entityId: order.id,
    metadata: { channel: input.channel, tenantId: scope.tenantId, principalId: scope.principalId,
      membershipId: scope.membershipId, total: review.total, lineCount: review.lines.length },
  } });
  return { orderId: order.id, orderNumber: order.orderNumber, status: "PENDING_APPROVAL", currency: "KES", total: review.total, replayed: false };
}

/** Website entry point: same service, opaque bearer session, ORDER_SUBMIT membership. */
export async function submitBuyerCartOrder(
  db: PrismaClient,
  sessionToken: string,
  input: { tenantId: string; requestKey: string; siteNumber: number | null; confirmationCode: string },
): Promise<SubmittedOrder> {
  if (!input.tenantId?.trim() || input.tenantId.length > 128) throw new BuyerOrderSubmissionError("INVALID_INPUT");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(input.requestKey ?? "")) throw new BuyerOrderSubmissionError("INVALID_INPUT");
  return db.$transaction(async (tx) => {
    const locked = await lockBuyerAuthorization(tx, sessionToken, input.tenantId, undefined, "ORDER_SUBMIT");
    const result = await submitBuyerCartOrderForLockedScope(tx, {
      tenantId: locked.tenant.id, buyerId: locked.tenant.buyerId, principalId: locked.principal.id,
      membershipId: locked.membership.id, now: locked.checkedAt,
    }, { channel: "WEBSITE", ...input });
    await assertBuyerAuthorizationFresh(tx, locked);
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function reviewBuyerCartOrder(
  db: PrismaClient, sessionToken: string, input: { tenantId: string; siteNumber: number | null },
): Promise<OrderReview> {
  return db.$transaction(async (tx) => {
    const locked = await lockBuyerAuthorization(tx, sessionToken, input.tenantId, undefined, "ORDER_SUBMIT");
    return reviewBuyerCartOrderForLockedScope(tx, {
      tenantId: locked.tenant.id, buyerId: locked.tenant.buyerId, principalId: locked.principal.id,
      membershipId: locked.membership.id, now: locked.checkedAt,
    }, { siteNumber: input.siteNumber });
  });
}
