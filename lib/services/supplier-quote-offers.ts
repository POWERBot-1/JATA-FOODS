import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";
import { assertOfferCapacityLedger, lockOffers } from "./supplier-capacity";

const MAX_VALIDITY_DAYS = 30;
const AVAILABILITY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class SupplierQuoteOfferRejectedError extends Error {
  constructor(message = "Supplier quote offer is not eligible") {
    super(message);
    this.name = "SupplierQuoteOfferRejectedError";
  }
}
export class SupplierQuoteOfferConflictError extends Error {
  constructor() {
    super("A supplier offer already exists for this buyer request");
    this.name = "SupplierQuoteOfferConflictError";
  }
}

export function validateSupplierQuoteOfferSubmission(requestNumber: unknown, validUntil: unknown, now = new Date()) {
  if (typeof requestNumber !== "string" || !/^JQR-[A-Z0-9]{16}$/.test(requestNumber)) {
    throw new SupplierQuoteOfferRejectedError("A valid buyer quote request number is required");
  }
  const expiry = validUntil instanceof Date ? validUntil : new Date(String(validUntil ?? ""));
  if (!Number.isFinite(expiry.getTime()) || expiry <= now ||
      expiry.getTime() > now.getTime() + MAX_VALIDITY_DAYS * 24 * 60 * 60 * 1000) {
    throw new SupplierQuoteOfferRejectedError("Offer validity must be within the next 30 days");
  }
  return { requestNumber, validUntil: expiry };
}

export function supplierCanQuoteRequestedQuantity(input: {
  available: boolean;
  currency: string;
  availableQuantity: Prisma.Decimal;
  remainingCapacity: Prisma.Decimal;
  minimumOrderQty: Prisma.Decimal;
  requestedQuantity: Prisma.Decimal;
  priceValidUntil: Date | null;
  lastAvailabilityConfirmedAt: Date | null;
  coldChainCapable: boolean;
  requiresColdChain: boolean;
  validUntil: Date;
  now: Date;
}): boolean {
  return input.available && input.currency === "KES" &&
    input.availableQuantity.greaterThanOrEqualTo(input.requestedQuantity) &&
    input.remainingCapacity.greaterThanOrEqualTo(input.requestedQuantity) &&
    input.minimumOrderQty.lessThanOrEqualTo(input.requestedQuantity) &&
    Boolean(input.priceValidUntil && input.priceValidUntil >= input.validUntil) &&
    Boolean(input.lastAvailabilityConfirmedAt &&
      input.lastAvailabilityConfirmedAt.getTime() >= input.now.getTime() - AVAILABILITY_MAX_AGE_MS) &&
    (!input.requiresColdChain || input.coldChainCapable);
}

/**
 * Snapshot supplier-owned, currently valid catalogue prices into one offer.
 * This records a commercial offer only: it does not reserve inventory, accept
 * a buyer order, create a purchase order, or trigger payment/dispatch.
 */
export async function submitSupplierQuoteOffer(
  db: PrismaClient,
  input: { session: ResolvedSupplierSession; requestNumber: unknown; validUntil: unknown },
): Promise<{ offerNumber: string; lineCount: number; currency: "KES"; subtotal: string }> {
  if (!input.session?.id || !input.session.principalId || !input.session.supplierId ||
      !input.session.membership.membershipId || !input.session.membership.capabilities.includes("OFFER_WRITE")) {
    throw new SupplierQuoteOfferRejectedError("An active OFFER_WRITE supplier membership is required");
  }
  const initialNow = new Date();
  const { requestNumber, validUntil } = validateSupplierQuoteOfferSubmission(input.requestNumber, input.validUntil, initialNow);

  try {
    return await db.$transaction(async tx => {
      const sessionRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommerceSession" WHERE id = ${input.session.id} FOR SHARE`;
      const principalRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommercePrincipal" WHERE id = ${input.session.principalId} FOR UPDATE`;
      const supplierRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Supplier" WHERE id = ${input.session.supplierId} FOR UPDATE`;
      const membershipRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierMembership" WHERE id = ${input.session.membership.membershipId} FOR UPDATE`;
      const [commerceSession, principal, supplier, membership, clock] = await Promise.all([
        tx.commerceSession.findUnique({ where: { id: input.session.id },
          select: { id: true, principalId: true, expiresAt: true, revokedAt: true, rotatedAt: true, authenticatedAt: true } }),
        tx.commercePrincipal.findUnique({ where: { id: input.session.principalId },
          select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } }),
        tx.supplier.findUnique({ where: { id: input.session.supplierId },
          select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } }),
        tx.supplierMembership.findUnique({ where: { id: input.session.membership.membershipId },
          select: { id: true, supplierId: true, principalId: true, status: true, expiresAt: true, revokedAt: true, approvedAt: true, approvalRef: true, capabilities: true } }),
        tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`,
      ]);
      const now = clock?.[0]?.now;
      if (sessionRows.length !== 1 || principalRows.length !== 1 || supplierRows.length !== 1 || membershipRows.length !== 1 ||
          !(now instanceof Date) || !commerceSession || commerceSession.principalId !== input.session.principalId ||
          commerceSession.revokedAt || commerceSession.rotatedAt || commerceSession.expiresAt <= now ||
          commerceSession.authenticatedAt > now || !principal || principal.kind !== "SUPPLIER" ||
          principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt ||
          !supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
          !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
          !membership || membership.supplierId !== supplier.id || membership.principalId !== principal.id ||
          membership.status !== "ACTIVE" || !membership.approvedAt || membership.approvedAt > now ||
          !membership.approvalRef?.trim() || membership.revokedAt ||
          (membership.expiresAt && membership.expiresAt <= now) ||
          !membership.capabilities.includes("OFFER_WRITE") ||
          !input.session.membership.capabilities.includes("OFFER_WRITE")) {
        throw new SupplierQuoteOfferRejectedError("Supplier session, approval, food-safety evidence or OFFER_WRITE membership is no longer valid");
      }
      if (validUntil <= now || validUntil.getTime() > now.getTime() + MAX_VALIDITY_DAYS * 24 * 60 * 60 * 1000) {
        throw new SupplierQuoteOfferRejectedError("Offer validity must be within the next 30 days");
      }

      const [request] = await tx.$queryRaw<Array<{ id: string; requestNumber: string; status: string; currency: string }>>`
        SELECT id, "requestNumber", status::text AS status, currency
        FROM "BuyerQuoteRequest" WHERE "requestNumber" = ${requestNumber} FOR UPDATE`;
      if (!request || !["SUBMITTED", "UNDER_REVIEW"].includes(request.status) || request.currency !== "KES") {
        throw new SupplierQuoteOfferRejectedError("Buyer quote request is not open for supplier offers");
      }
      const requestLines = await tx.buyerQuoteRequestLine.findMany({
        where: { requestId: request.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { productId: true, productName: true, productSku: true, baseUnit: true, quantity: true, currency: true },
      });
      if (!requestLines.length || requestLines.some(line => line.currency !== "KES" || !line.quantity.greaterThan(0))) {
        throw new SupplierQuoteOfferRejectedError("Buyer request has no eligible KES line items");
      }
      const duplicate = await tx.supplierQuoteOffer.findUnique({
        where: { requestId_supplierId: { requestId: request.id, supplierId: supplier.id } },
        select: { id: true },
      });
      if (duplicate) throw new SupplierQuoteOfferConflictError();

      const supplierProducts = await tx.supplierProduct.findMany({
        where: { supplierId: supplier.id, productId: { in: requestLines.map(line => line.productId) } },
        select: { id: true },
      });
      const offerIds = supplierProducts.map(offer => offer.id);
      if (!offerIds.length) throw new SupplierQuoteOfferRejectedError("Supplier has no matching catalogue products");
      await lockOffers(tx, offerIds);
      const [offers, products] = await Promise.all([
        tx.supplierProduct.findMany({
          where: { id: { in: offerIds }, supplierId: supplier.id },
          select: { id: true, productId: true, supplierSku: true, unitCost: true, currency: true,
            minimumOrderQty: true, leadTimeHours: true, available: true, availableQuantity: true,
            capacityQuantity: true, coldChainCapable: true, lastAvailabilityConfirmedAt: true,
            priceValidUntil: true, product: { select: { id: true, name: true, sku: true, baseUnit: true, status: true, requiresColdChain: true } } },
        }),
        tx.product.findMany({ where: { id: { in: requestLines.map(line => line.productId) }, status: "ACTIVE" },
          select: { id: true } }),
      ]);
      const activeProducts = new Set(products.map(product => product.id));
      const offerByProduct = new Map(offers.map(offer => [offer.productId, offer]));
      const lines: Array<{ supplierProductId: string; productId: string; productName: string; productSku: string;
        baseUnit: string; quantity: Prisma.Decimal; unitPrice: Prisma.Decimal; lineTotal: Prisma.Decimal;
        minimumOrderQty: Prisma.Decimal; availableQuantity: Prisma.Decimal; leadTimeHours: number | null; currency: string }> = [];
      let subtotal = new Prisma.Decimal(0);
      for (const requested of requestLines) {
        const offer = offerByProduct.get(requested.productId);
        if (!offer || !activeProducts.has(requested.productId)) continue;
        const ledger = await assertOfferCapacityLedger(tx, offer.id);
        if (!supplierCanQuoteRequestedQuantity({
          available: offer.available, currency: offer.currency, availableQuantity: offer.availableQuantity,
          remainingCapacity: ledger.remaining, minimumOrderQty: offer.minimumOrderQty,
          requestedQuantity: requested.quantity, priceValidUntil: offer.priceValidUntil,
          lastAvailabilityConfirmedAt: offer.lastAvailabilityConfirmedAt, coldChainCapable: offer.coldChainCapable,
          requiresColdChain: offer.product.requiresColdChain, validUntil, now,
        })) continue;
        const lineTotal = offer.unitCost.mul(requested.quantity).toDecimalPlaces(2);
        subtotal = subtotal.add(lineTotal);
        lines.push({
          supplierProductId: offer.id, productId: offer.productId,
          productName: requested.productName, productSku: requested.productSku, baseUnit: requested.baseUnit,
          quantity: requested.quantity, unitPrice: offer.unitCost, lineTotal,
          minimumOrderQty: offer.minimumOrderQty, availableQuantity: offer.availableQuantity,
          leadTimeHours: offer.leadTimeHours, currency: "KES",
        });
      }
      if (!lines.length) throw new SupplierQuoteOfferRejectedError("No requested products meet this supplier's current price, minimum order, availability and capacity terms");
      if (subtotal.greaterThan(new Prisma.Decimal("9999999999.99"))) {
        throw new SupplierQuoteOfferRejectedError("Supplier offer exceeds supported KES amount");
      }
      const offerNumber = `JSO-${randomBytes(8).toString("hex").toUpperCase()}`;
      await tx.supplierQuoteOffer.create({
        data: {
          offerNumber, requestId: request.id, supplierId: supplier.id, status: "SUBMITTED",
          currency: "KES", subtotal, validUntil, submittedAt: now,
          lines: { create: lines },
        },
        select: { id: true },
      });
      await tx.supplierAuditEvent.create({
        data: { supplierId: supplier.id, principalId: principal.id,
          action: "SUPPLIER_QUOTE_OFFER_SUBMITTED", entityType: "BuyerQuoteRequest",
          entityId: request.id, metadata: { offerNumber, requestNumber, lineCount: lines.length, currency: "KES" },
          createdAt: now },
      });
      return { offerNumber, lineCount: lines.length, currency: "KES" as const, subtotal: subtotal.toFixed(2) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof SupplierQuoteOfferRejectedError || error instanceof SupplierQuoteOfferConflictError) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new SupplierQuoteOfferConflictError();
    }
    throw error;
  }
}
