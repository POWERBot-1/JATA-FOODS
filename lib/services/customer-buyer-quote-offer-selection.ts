import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  assertBuyerAuthorizationFresh,
  lockBuyerAuthorization,
  requireBuyerStepUp,
} from "./buyer-authorization-transaction";
import {
  BuyerQuoteRequestInputError,
  BuyerQuoteRequestNotFoundError,
  validateBuyerQuoteRequestNumber,
} from "./customer-buyer-quote-requests";

export class BuyerQuoteOfferSelectionRejectedError extends Error {
  constructor(message = "Buyer quote offer cannot be selected") {
    super(message);
    this.name = "BuyerQuoteOfferSelectionRejectedError";
  }
}
export class BuyerQuoteOfferSelectionConflictError extends Error {
  constructor() {
    super("A supplier offer has already been selected for this quote request");
    this.name = "BuyerQuoteOfferSelectionConflictError";
  }
}

export function validateSupplierOfferNumber(value: unknown): string {
  if (typeof value !== "string" || !/^JSO-[A-F0-9]{16}$/.test(value)) {
    throw new BuyerQuoteRequestInputError("A valid supplier offer number is required");
  }
  return value;
}

/**
 * Buyer selection is a request for commercial/procurement review, not a binding
 * purchase order or supplier acceptance. No stock, capacity or funds are held.
 */
export async function selectBuyerQuoteOffer(
  db: PrismaClient,
  sessionToken: string,
  input: { tenantId: string; requestNumber: unknown; offerNumber: unknown },
): Promise<{ selectionNumber: string; status: "PENDING_REVIEW"; currency: "KES"; subtotal: string; replayed: boolean }> {
  if (!input.tenantId || input.tenantId.length > 128) throw new BuyerQuoteRequestInputError("A valid tenantId is required");
  const requestNumber = validateBuyerQuoteRequestNumber(input.requestNumber);
  const offerNumber = validateSupplierOfferNumber(input.offerNumber);

  try {
    return await db.$transaction(async tx => {
      const authorization = await lockBuyerAuthorization(tx, sessionToken, input.tenantId, undefined, "ORDER_SUBMIT");
      const request = await tx.buyerQuoteRequest.findFirst({
        where: {
          requestNumber,
          tenantId: authorization.tenant.id,
          buyerId: authorization.tenant.buyerId,
          principalId: authorization.principal.id,
          membershipId: authorization.membership.id,
        },
        select: { id: true, requestNumber: true, status: true, currency: true },
      });
      if (!request) throw new BuyerQuoteRequestNotFoundError();
      const requestLocks = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "BuyerQuoteRequest" WHERE id = ${request.id} FOR UPDATE`;
      if (requestLocks.length !== 1 || !["SUBMITTED", "UNDER_REVIEW"].includes(request.status) || request.currency !== "KES") {
        throw new BuyerQuoteOfferSelectionRejectedError("Buyer quote request is not open for offer selection");
      }

      const existing = await tx.buyerQuoteOfferSelection.findUnique({
        where: { requestId: request.id },
        select: { selectionNumber: true, offerId: true, status: true, currency: true, subtotal: true },
      });
      if (existing) {
        const selectedOffer = await tx.supplierQuoteOffer.findFirst({
          where: { id: existing.offerId, requestId: request.id, offerNumber },
          select: { id: true },
        });
        if (!selectedOffer) throw new BuyerQuoteOfferSelectionConflictError();
        await assertBuyerAuthorizationFresh(tx, authorization);
        return { selectionNumber: existing.selectionNumber, status: "PENDING_REVIEW" as const,
          currency: "KES" as const, subtotal: existing.subtotal.toFixed(2), replayed: true };
      }

      const offerLocks = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierQuoteOffer" WHERE "requestId" = ${request.id} AND "offerNumber" = ${offerNumber} FOR UPDATE`;
      if (offerLocks.length !== 1) throw new BuyerQuoteOfferSelectionRejectedError("Supplier offer is unavailable");
      const now = await assertBuyerAuthorizationFresh(tx, authorization);
      const offer = await tx.supplierQuoteOffer.findFirst({
        where: {
          requestId: request.id,
          offerNumber,
          status: "SUBMITTED",
          currency: "KES",
          validUntil: { gt: now },
          supplier: { status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: { gt: now } },
        },
        select: {
          id: true, subtotal: true, currency: true, validUntil: true,
          supplier: { select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } },
          lines: { select: { productId: true, quantity: true, lineTotal: true, currency: true } },
        },
      });
      if (!offer || !offer.lines.length || offer.currency !== "KES" ||
          offer.lines.some(line => line.currency !== "KES" || !line.quantity.greaterThan(0) || !line.lineTotal.greaterThan(0))) {
        throw new BuyerQuoteOfferSelectionRejectedError("Supplier offer is expired or no longer eligible");
      }

      const requestedLines = await tx.buyerQuoteRequestLine.findMany({
        where: { requestId: request.id },
        select: { productId: true, quantity: true, currency: true },
      });
      const offeredByProduct = new Map(offer.lines.map(line => [line.productId, line]));
      if (!requestedLines.length || requestedLines.length !== offer.lines.length ||
          requestedLines.some(line => {
            const offered = offeredByProduct.get(line.productId);
            return !offered || line.currency !== "KES" || !offered.quantity.equals(line.quantity);
          })) {
        throw new BuyerQuoteOfferSelectionRejectedError("Only a complete offer matching every requested product and quantity can be selected");
      }
      const calculatedSubtotal = offer.lines.reduce((sum, line) => sum.add(line.lineTotal), new Prisma.Decimal(0)).toDecimalPlaces(2);
      if (!calculatedSubtotal.equals(offer.subtotal)) {
        throw new BuyerQuoteOfferSelectionRejectedError("Supplier offer totals do not reconcile");
      }

      await requireBuyerStepUp(tx, authorization);
      const selectionNumber = `JQS-${randomBytes(8).toString("hex").toUpperCase()}`;
      const selection = await tx.buyerQuoteOfferSelection.create({
        data: {
          selectionNumber, requestId: request.id, offerId: offer.id,
          principalId: authorization.principal.id, membershipId: authorization.membership.id,
          tenantId: authorization.tenant.id, buyerId: authorization.tenant.buyerId,
          status: "PENDING_REVIEW", currency: "KES", subtotal: offer.subtotal, selectedAt: now,
        },
        select: { selectionNumber: true, status: true, currency: true, subtotal: true },
      });
      await assertBuyerAuthorizationFresh(tx, authorization);
      await requireBuyerStepUp(tx, authorization);
      return { selectionNumber: selection.selectionNumber, status: "PENDING_REVIEW" as const,
        currency: "KES" as const, subtotal: selection.subtotal.toFixed(2), replayed: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof BuyerQuoteOfferSelectionRejectedError ||
        error instanceof BuyerQuoteOfferSelectionConflictError ||
        error instanceof BuyerQuoteRequestInputError ||
        error instanceof BuyerQuoteRequestNotFoundError) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new BuyerQuoteOfferSelectionConflictError();
    }
    throw error;
  }
}
