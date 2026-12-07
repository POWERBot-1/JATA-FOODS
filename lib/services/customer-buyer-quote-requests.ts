import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { BuyerAuthorizationRejectedError, assertBuyerAuthorizationFresh, lockBuyerAuthorization, requireBuyerStepUp } from "./buyer-authorization-transaction";

export class BuyerQuoteRequestNotFoundError extends Error {
  constructor() { super("Quote request not found"); this.name = "BuyerQuoteRequestNotFoundError"; }
}

export class BuyerQuoteRequestInputError extends Error {
  constructor(message: string) { super(message); this.name = "BuyerQuoteRequestInputError"; }
}
export class BuyerQuoteRequestVersionConflictError extends Error {
  constructor() { super("The cart changed; refresh it before requesting a quote"); this.name = "BuyerQuoteRequestVersionConflictError"; }
}
export class BuyerQuoteRequestCartUnavailableError extends Error {
  constructor() { super("An active non-empty buyer cart is required"); this.name = "BuyerQuoteRequestCartUnavailableError"; }
}
export class BuyerQuoteRequestPriceUnavailableError extends Error {
  constructor() { super("A cart product no longer has a valid KES buyer price or minimum quantity"); this.name = "BuyerQuoteRequestPriceUnavailableError"; }
}
export class BuyerQuoteRequestIdempotencyConflictError extends Error {
  constructor() { super("This idempotency key was already used for a different cart version"); this.name = "BuyerQuoteRequestIdempotencyConflictError"; }
}

export function validateBuyerQuoteRequestNumber(value: unknown): string {
  if (typeof value !== "string" || !/^JQR-[A-Z0-9]{16}$/.test(value)) {
    throw new BuyerQuoteRequestInputError("A valid quote request number is required");
  }
  return value;
}

export function validateQuoteRequestIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || value.length < 8 || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw new BuyerQuoteRequestInputError("A valid 8–128 character idempotency key is required");
  }
  return value;
}

function assertVersion(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new BuyerQuoteRequestInputError("A non-negative expectedVersion is required");
  }
}

async function currentPrice(tx: Prisma.TransactionClient, buyerId: string, productId: string, now: Date) {
  const validity = {
    productId,
    isActive: true,
    validFrom: { lte: now },
    OR: [{ validUntil: null }, { validUntil: { gt: now } }],
  };
  const specific = await tx.productPrice.findFirst({
    where: { ...validity, buyerId },
    orderBy: { validFrom: "desc" },
    select: { id: true, unitPrice: true, currency: true, minimumQty: true },
  });
  if (specific) return specific;
  return tx.productPrice.findFirst({
    where: { ...validity, buyerId: null },
    orderBy: { validFrom: "desc" },
    select: { id: true, unitPrice: true, currency: true, minimumQty: true },
  });
}

export async function createBuyerQuoteRequest(
  db: PrismaClient,
  sessionToken: string,
  input: { tenantId: string; expectedVersion: unknown; idempotencyKey: unknown },
) {
  assertVersion(input.expectedVersion);
  const idempotencyKey = validateQuoteRequestIdempotencyKey(input.idempotencyKey);
  if (!input.tenantId || input.tenantId.length > 128) throw new BuyerQuoteRequestInputError("A valid tenantId is required");

  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, input.tenantId, undefined, "QUOTE_REQUEST");
    const candidate = await tx.buyerCart.findFirst({
      where: {
        tenantId: authorization.tenant.id,
        buyerId: authorization.tenant.buyerId,
        principalId: authorization.principal.id,
        membershipId: authorization.membership.id,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    if (!candidate) throw new BuyerQuoteRequestCartUnavailableError();

    const [lockedCart] = await tx.$queryRaw<Array<{ id: string; version: number }>>`
      SELECT id, version FROM "BuyerCart"
      WHERE id = ${candidate.id} AND "tenantId" = ${authorization.tenant.id}
        AND "buyerId" = ${authorization.tenant.buyerId}
        AND "principalId" = ${authorization.principal.id}
        AND "membershipId" = ${authorization.membership.id}
        AND status = 'ACTIVE'::"BuyerCartStatus"
      FOR UPDATE`;
    if (!lockedCart) throw new BuyerQuoteRequestCartUnavailableError();

    const existing = await tx.buyerQuoteRequest.findUnique({
      where: {
        tenantId_principalId_idempotencyKey: {
          tenantId: authorization.tenant.id,
          principalId: authorization.principal.id,
          idempotencyKey,
        },
      },
      select: { id: true, requestNumber: true, cartId: true, cartVersion: true, status: true, observedSubtotal: true, currency: true },
    });
    if (existing) {
      if (existing.cartId !== lockedCart.id || existing.cartVersion !== input.expectedVersion) {
        throw new BuyerQuoteRequestIdempotencyConflictError();
      }
      return {
        requestNumber: existing.requestNumber,
        status: existing.status,
        currency: existing.currency,
        observedSubtotal: existing.observedSubtotal.toFixed(2),
        replayed: true,
      };
    }

    if (lockedCart.version !== input.expectedVersion) throw new BuyerQuoteRequestVersionConflictError();
    const cart = await tx.buyerCart.findUnique({
      where: { id: lockedCart.id },
      include: {
        lines: {
          orderBy: { createdAt: "asc" },
          include: { product: { select: { id: true, name: true, sku: true, baseUnit: true, status: true } } },
        },
      },
    });
    if (!cart || cart.status !== "ACTIVE" || cart.lines.length === 0) throw new BuyerQuoteRequestCartUnavailableError();

    const lineSnapshots: Array<{
      productId: string; productName: string; productSku: string; baseUnit: string;
      quantity: Prisma.Decimal; observedUnitPrice: Prisma.Decimal;
      observedLineTotal: Prisma.Decimal; minimumQty: Prisma.Decimal; currency: string;
    }> = [];
    let subtotal = new Prisma.Decimal(0);
    for (const line of cart.lines) {
      if (line.product.status !== "ACTIVE") throw new BuyerQuoteRequestPriceUnavailableError();
      const price = await currentPrice(tx, authorization.tenant.buyerId, line.product.id, authorization.checkedAt);
      if (!price || price.currency !== "KES" || line.quantity.lt(price.minimumQty) || !price.unitPrice.gt(0)) {
        throw new BuyerQuoteRequestPriceUnavailableError();
      }
      const lineTotal = line.quantity.mul(price.unitPrice).toDecimalPlaces(2);
      subtotal = subtotal.add(lineTotal);
      lineSnapshots.push({
        productId: line.product.id,
        productName: line.product.name,
        productSku: line.product.sku,
        baseUnit: line.product.baseUnit,
        quantity: line.quantity,
        observedUnitPrice: price.unitPrice,
        observedLineTotal: lineTotal,
        minimumQty: price.minimumQty,
        currency: "KES",
      });
    }
    if (subtotal.gt("9999999999.99")) throw new BuyerQuoteRequestInputError("Cart value exceeds the supported quote request limit");
    await requireBuyerStepUp(tx, authorization);

    const request = await tx.buyerQuoteRequest.create({
      data: {
        requestNumber: `JQR-${randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`,
        tenantId: authorization.tenant.id,
        buyerId: authorization.tenant.buyerId,
        principalId: authorization.principal.id,
        membershipId: authorization.membership.id,
        cartId: cart.id,
        cartVersion: cart.version,
        idempotencyKey,
        status: "SUBMITTED",
        currency: "KES",
        observedSubtotal: subtotal,
        lines: { create: lineSnapshots },
      },
      select: { requestNumber: true, status: true, currency: true, observedSubtotal: true },
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    await requireBuyerStepUp(tx, authorization);
    return {
      requestNumber: request.requestNumber,
      status: request.status,
      currency: request.currency,
      observedSubtotal: request.observedSubtotal.toFixed(2),
      replayed: false,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

function mapBuyerQuoteRequestSummaries(requests: Array<{
  requestNumber: string; status: string; currency: string; observedSubtotal: Prisma.Decimal;
  submittedAt: Date; reviewedAt: Date | null;
  lines: Array<{ productName: string; productSku: string; baseUnit: string; quantity: Prisma.Decimal; observedUnitPrice: Prisma.Decimal; observedLineTotal: Prisma.Decimal }>;
}>) {
  return requests.map((request) => ({
    ...request,
    observedSubtotal: request.observedSubtotal.toFixed(2),
    lines: request.lines.map((line) => ({
      ...line,
      quantity: line.quantity.toString(),
      observedUnitPrice: line.observedUnitPrice.toFixed(2),
      observedLineTotal: line.observedLineTotal.toFixed(2),
    })),
  }));
}

const quoteRequestSummarySelect = {
  requestNumber: true,
  status: true,
  currency: true,
  observedSubtotal: true,
  submittedAt: true,
  reviewedAt: true,
  lines: { select: { productName: true, productSku: true, baseUnit: true, quantity: true, observedUnitPrice: true, observedLineTotal: true } },
} as const;

/** Authenticated website buyer quote-request list. */
export async function listBuyerQuoteRequests(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
) {
  if (!tenantId || tenantId.length > 128) throw new BuyerQuoteRequestInputError("A valid tenantId is required");
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "QUOTE_REQUEST");
    const requests = await tx.buyerQuoteRequest.findMany({
      where: {
        tenantId: authorization.tenant.id,
        buyerId: authorization.tenant.buyerId,
        principalId: authorization.principal.id,
        membershipId: authorization.membership.id,
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: quoteRequestSummarySelect,
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    return mapBuyerQuoteRequestSummaries(requests);
  });
}
export async function getBuyerQuoteRequest(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
  requestNumber: unknown,
) {
  if (!tenantId || tenantId.length > 128) throw new BuyerQuoteRequestInputError("A valid tenantId is required");
  const canonicalRequestNumber = validateBuyerQuoteRequestNumber(requestNumber);
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "QUOTE_REQUEST");
    const request = await tx.buyerQuoteRequest.findFirst({
      where: {
        requestNumber: canonicalRequestNumber,
        tenantId: authorization.tenant.id,
        buyerId: authorization.tenant.buyerId,
        principalId: authorization.principal.id,
        membershipId: authorization.membership.id,
      },
      select: {
        requestNumber: true,
        status: true,
        currency: true,
        observedSubtotal: true,
        submittedAt: true,
        reviewedAt: true,
        createdAt: true,
        updatedAt: true,
        lines: {
          orderBy: { createdAt: "asc" },
          select: {
            productName: true,
            productSku: true,
            baseUnit: true,
            quantity: true,
            observedUnitPrice: true,
            observedLineTotal: true,
            minimumQty: true,
            currency: true,
          },
        },
      },
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    if (!request) throw new BuyerQuoteRequestNotFoundError();
    return {
      ...request,
      observedSubtotal: request.observedSubtotal.toFixed(2),
      lines: request.lines.map((line) => ({
        ...line,
        quantity: line.quantity.toString(),
        observedUnitPrice: line.observedUnitPrice.toFixed(2),
        observedLineTotal: line.observedLineTotal.toFixed(2),
        minimumQty: line.minimumQty.toString(),
      })),
    };
  });
}

/** Verified non-session channel quote-request list (e.g. WhatsApp linked principal). */
export async function listBuyerQuoteRequestsForPrincipal(
  db: PrismaClient,
  input: { tenantId: string; principalId: string },
) {
  if (!input.tenantId?.trim() || input.tenantId.length > 128) throw new BuyerQuoteRequestInputError("A valid tenantId is required");
  if (!input.principalId?.trim() || input.principalId.length > 128) throw new BuyerQuoteRequestInputError("A valid principal is required");
  const { lockBuyerPrincipalAuthorization, assertBuyerPrincipalAuthorizationFresh } = await import("./buyer-authorization-transaction");
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerPrincipalAuthorization(tx, input.principalId, input.tenantId, "ORDER_READ");
    const requests = await tx.buyerQuoteRequest.findMany({
      where: {
        tenantId: authorization.tenant.id,
        buyerId: authorization.tenant.buyerId,
        principalId: authorization.principal.id,
        membershipId: authorization.membership.id,
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: quoteRequestSummarySelect,
    });
    await assertBuyerPrincipalAuthorizationFresh(tx, authorization);
    return mapBuyerQuoteRequestSummaries(requests);
  });
}


/** WhatsApp quote-request read that retains the caller's identity and membership locks. */
export async function listBuyerQuoteRequestsForLockedScope(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; buyerId: string; principalId: string; membershipId: string },
) {
  if (!input.tenantId?.trim() || input.tenantId.length > 128 ||
      !input.buyerId?.trim() || input.buyerId.length > 128 ||
      !input.principalId?.trim() || input.principalId.length > 128 ||
      !input.membershipId?.trim() || input.membershipId.length > 128) {
    throw new BuyerQuoteRequestInputError("A valid locked buyer scope is required");
  }
  const { lockBuyerPrincipalAuthorization, assertBuyerPrincipalAuthorizationFresh } = await import("./buyer-authorization-transaction");
  const authorization = await lockBuyerPrincipalAuthorization(tx, input.principalId, input.tenantId, "ORDER_READ");
  if (authorization.tenant.buyerId !== input.buyerId || authorization.membership.id !== input.membershipId) {
    throw new BuyerAuthorizationRejectedError();
  }
  const requests = await tx.buyerQuoteRequest.findMany({
    where: {
      tenantId: authorization.tenant.id,
      buyerId: authorization.tenant.buyerId,
      principalId: authorization.principal.id,
      membershipId: authorization.membership.id,
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: quoteRequestSummarySelect,
  });
  await assertBuyerPrincipalAuthorizationFresh(tx, authorization);
  return mapBuyerQuoteRequestSummaries(requests);
}
