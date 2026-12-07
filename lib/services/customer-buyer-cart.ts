import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertBuyerAuthorizationFresh, lockBuyerAuthorization, BuyerAuthorizationRejectedError, requireBuyerStepUp } from "./buyer-authorization-transaction";

export class BuyerCartVersionConflictError extends Error {
  constructor() { super("Buyer cart changed; refresh before retrying"); this.name = "BuyerCartVersionConflictError"; }
}
export class BuyerCartProductUnavailableError extends Error {
  constructor() { super("Product is not currently available at a valid buyer price"); this.name = "BuyerCartProductUnavailableError"; }
}
export class BuyerCartInputError extends Error {
  constructor(message: string) { super(message); this.name = "BuyerCartInputError"; }
}

export function parseBuyerCartQuantity(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 999999999.999) {
    throw new BuyerCartInputError("Quantity must be a positive finite number");
  }
  if (Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-7) {
    throw new BuyerCartInputError("Quantity supports at most three decimal places");
  }
  return value.toFixed(3);
}

type CurrentPrice = { unitPrice: Prisma.Decimal; currency: string; minimumQty: Prisma.Decimal };

async function currentBuyerPrice(
  tx: Prisma.TransactionClient,
  buyerId: string,
  productId: string,
  now: Date,
): Promise<CurrentPrice | null> {
  const valid = { isActive: true, validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }] };
  const buyerSpecific = await tx.productPrice.findFirst({
    where: { ...valid, productId, buyerId },
    orderBy: { validFrom: "desc" },
    select: { unitPrice: true, currency: true, minimumQty: true },
  });
  if (buyerSpecific) return buyerSpecific;
  return tx.productPrice.findFirst({
    where: { ...valid, productId, buyerId: null },
    orderBy: { validFrom: "desc" },
    select: { unitPrice: true, currency: true, minimumQty: true },
  });
}

async function readCart(tx: Prisma.TransactionClient, tenantId: string, buyerId: string, principalId: string, membershipId: string) {
  return tx.buyerCart.findFirst({
    where: { tenantId, buyerId, principalId, membershipId, status: "ACTIVE" },
    include: {
      lines: {
        orderBy: { createdAt: "asc" },
        include: { product: { select: { id: true, sku: true, name: true, baseUnit: true, status: true } } },
      },
    },
  });
}

async function lockOrCreateCart(
  tx: Prisma.TransactionClient,
  scope: { tenantId: string; buyerId: string; principalId: string; membershipId: string },
) {
  const cart = await tx.buyerCart.upsert({
    where: { tenantId_principalId_status: { tenantId: scope.tenantId, principalId: scope.principalId, status: "ACTIVE" } },
    create: { ...scope, status: "ACTIVE" },
    update: { membershipId: scope.membershipId },
    select: { id: true },
  });
  const rows = await tx.$queryRaw<Array<{ id: string; version: number }>>`SELECT id, version FROM "BuyerCart" WHERE id = ${cart.id} FOR UPDATE`;
  if (!rows[0]) throw new BuyerAuthorizationRejectedError();
  return rows[0];
}

function assertExpectedVersion(actual: number, expected: unknown) {
  if (!Number.isSafeInteger(expected) || expected !== actual) throw new BuyerCartVersionConflictError();
}

type BuyerCartScope = { tenantId: string; buyerId: string; principalId: string; membershipId: string; now: Date };

export async function getBuyerCartForLockedScope(
  tx: Prisma.TransactionClient,
  scope: BuyerCartScope,
) {
  const cart = await readCart(tx, scope.tenantId, scope.buyerId, scope.principalId, scope.membershipId);
  if (!cart) return { cartId: null, version: 0, lines: [] };
  const lines = await Promise.all(cart.lines.map(async (line) => {
    const price = line.product.status === "ACTIVE"
      ? await currentBuyerPrice(tx, scope.buyerId, line.product.id, scope.now)
      : null;
    const quantity = Number(line.quantity.toString());
    const unitPrice = price && price.currency === "KES" ? Number(price.unitPrice.toString()) : null;
    return {
      lineId: line.id,
      productId: line.product.id,
      sku: line.product.sku,
      name: line.product.name,
      baseUnit: line.product.baseUnit,
      quantity,
      currency: unitPrice === null ? null : "KES",
      unitPrice,
      lineTotal: unitPrice === null ? null : Number((quantity * unitPrice).toFixed(2)),
      minimumQty: price ? Number(price.minimumQty.toString()) : null,
      needsReview: unitPrice === null || (price !== null && quantity < Number(price.minimumQty.toString())),
    };
  }));
  return { cartId: cart.id, version: cart.version, lines };
}

/** Authenticated website buyer cart. */
export async function getBuyerCart(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
) {
  return db.$transaction(async (tx) => {
    const locked = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "CART_READ");
    return getBuyerCartForLockedScope(tx, {
      tenantId: locked.tenant.id, buyerId: locked.tenant.buyerId,
      principalId: locked.principal.id, membershipId: locked.membership.id, now: locked.checkedAt,
    });
  });
}
export async function setBuyerCartLine(
  db: PrismaClient,
  sessionToken: string,
  input: { tenantId: string; productId: string; quantity: unknown; expectedVersion: unknown },
) {
  const quantity = parseBuyerCartQuantity(input.quantity);
  if (!input.productId || input.productId.length > 128) throw new BuyerCartInputError("A valid product is required");
  return db.$transaction(async (tx) => {
    const locked = await lockBuyerAuthorization(tx, sessionToken, input.tenantId, undefined, "CART_CHANGE");
    await requireBuyerStepUp(tx, locked);
    const cart = await lockOrCreateCart(tx, {
      tenantId: locked.tenant.id, buyerId: locked.tenant.buyerId,
      principalId: locked.principal.id, membershipId: locked.membership.id,
    });
    assertExpectedVersion(cart.version, input.expectedVersion);

    const product = await tx.product.findFirst({
      where: { id: input.productId, status: "ACTIVE" },
      select: { id: true },
    });
    const price = product ? await currentBuyerPrice(tx, locked.tenant.buyerId, product.id, locked.checkedAt) : null;
    if (!product || !price || price.currency !== "KES" || Number(quantity) < Number(price.minimumQty.toString())) {
      throw new BuyerCartProductUnavailableError();
    }

    await tx.buyerCartLine.upsert({
      where: { cartId_productId: { cartId: cart.id, productId: product.id } },
      create: { cartId: cart.id, productId: product.id, quantity },
      update: { quantity },
    });
    const updated = await tx.buyerCart.updateMany({
      where: { id: cart.id, version: cart.version, status: "ACTIVE" },
      data: { version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new BuyerCartVersionConflictError();
    await assertBuyerAuthorizationFresh(tx, locked);
    await requireBuyerStepUp(tx, locked);
    return { cartId: cart.id, version: cart.version + 1 };
  });
}

export async function removeBuyerCartLine(
  db: PrismaClient,
  sessionToken: string,
  input: { tenantId: string; lineId: string; expectedVersion: unknown },
) {
  if (!input.lineId || input.lineId.length > 128) throw new BuyerCartInputError("A valid cart line is required");
  return db.$transaction(async (tx) => {
    const locked = await lockBuyerAuthorization(tx, sessionToken, input.tenantId, undefined, "CART_CHANGE");
    await requireBuyerStepUp(tx, locked);
    const cart = await tx.buyerCart.findFirst({
      where: { tenantId: locked.tenant.id, buyerId: locked.tenant.buyerId, principalId: locked.principal.id,
        membershipId: locked.membership.id, status: "ACTIVE" },
      select: { id: true, version: true },
    });
    if (!cart) throw new BuyerCartInputError("Cart line was not found");
    const rows = await tx.$queryRaw<Array<{ id: string; version: number }>>`SELECT id, version FROM "BuyerCart" WHERE id = ${cart.id} FOR UPDATE`;
    if (!rows[0]) throw new BuyerAuthorizationRejectedError();
    assertExpectedVersion(rows[0].version, input.expectedVersion);
    const deleted = await tx.buyerCartLine.deleteMany({ where: { id: input.lineId, cartId: cart.id } });
    if (deleted.count !== 1) throw new BuyerCartInputError("Cart line was not found");
    const updated = await tx.buyerCart.updateMany({
      where: { id: cart.id, version: rows[0].version, status: "ACTIVE" },
      data: { version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new BuyerCartVersionConflictError();
    await assertBuyerAuthorizationFresh(tx, locked);
    await requireBuyerStepUp(tx, locked);
    return { cartId: cart.id, version: rows[0].version + 1 };
  });
}
