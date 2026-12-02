import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  assertBuyerAuthorizationFresh,
  lockBuyerAuthorization,
} from "./buyer-authorization-transaction";
import {
  BuyerQuoteRequestInputError,
  BuyerQuoteRequestNotFoundError,
  validateBuyerQuoteRequestNumber,
} from "./customer-buyer-quote-requests";

export async function listBuyerQuoteOffers(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
  requestNumber: unknown,
) {
  if (!tenantId || tenantId.length > 128) throw new BuyerQuoteRequestInputError("A valid tenantId is required");
  const canonicalRequestNumber = validateBuyerQuoteRequestNumber(requestNumber);
  return db.$transaction(async tx => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "QUOTE_REQUEST");
    const request = await tx.buyerQuoteRequest.findFirst({
      where: {
        requestNumber: canonicalRequestNumber,
        tenantId: authorization.tenant.id,
        buyerId: authorization.tenant.buyerId,
        principalId: authorization.principal.id,
        membershipId: authorization.membership.id,
      },
      select: { id: true, requestNumber: true, status: true, currency: true,
        lines: { select: { productId: true, quantity: true } } },
    });
    if (!request) throw new BuyerQuoteRequestNotFoundError();
    const now = await assertBuyerAuthorizationFresh(tx, authorization);
    const offers = await tx.supplierQuoteOffer.findMany({
      where: {
        requestId: request.id,
        status: "SUBMITTED",
        currency: "KES",
        validUntil: { gt: now },
        supplier: {
          status: "APPROVED",
          foodSafetyVerified: true,
          foodSafetyValidUntil: { gt: now },
        },
      },
      orderBy: [{ subtotal: "asc" }, { submittedAt: "asc" }],
      take: 50,
      select: {
        offerNumber: true,
        currency: true,
        subtotal: true,
        submittedAt: true,
        validUntil: true,
        supplier: { select: { legalName: true, tradingName: true, county: true, locality: true } },
        lines: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            productId: true,
            quantity: true,
            productName: true,
            productSku: true,
            baseUnit: true,
            unitPrice: true,
            lineTotal: true,
            minimumOrderQty: true,
            availableQuantity: true,
            leadTimeHours: true,
            currency: true,
          },
        },
      },
    });
    const selection = await tx.buyerQuoteOfferSelection.findUnique({
      where: { requestId: request.id },
      select: {
        selectionNumber: true,
        status: true,
        currency: true,
        subtotal: true,
        selectedAt: true,
        offer: { select: { offerNumber: true } },
      },
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    return {
      requestNumber: request.requestNumber,
      selection: selection ? {
        selectionNumber: selection.selectionNumber,
        status: selection.status,
        currency: "KES" as const,
        subtotal: selection.subtotal.toFixed(2),
        selectedAt: selection.selectedAt.toISOString(),
        offerNumber: selection.offer.offerNumber,
      } : null,
      requestStatus: request.status,
      currency: "KES" as const,
      offers: offers.map(offer => ({
        offerNumber: offer.offerNumber,
        supplierName: offer.supplier.tradingName?.trim() || offer.supplier.legalName,
        supplierLocation: [offer.supplier.locality, offer.supplier.county].filter(Boolean).join(", "),
        selectable: request.lines.length === offer.lines.length && request.lines.every(requested => {
          const offered = offer.lines.find(line => line.productId === requested.productId);
          return Boolean(offered && offered.quantity.equals(requested.quantity));
        }),
        currency: "KES" as const,
        subtotal: offer.subtotal.toFixed(2),
        submittedAt: offer.submittedAt.toISOString(),
        validUntil: offer.validUntil.toISOString(),
        lines: offer.lines.map(line => ({
          productName: line.productName,
          productSku: line.productSku,
          baseUnit: line.baseUnit,
          quantity: line.quantity.toString(),
          unitPrice: line.unitPrice.toFixed(2),
          lineTotal: line.lineTotal.toFixed(2),
          minimumOrderQty: line.minimumOrderQty.toString(),
          availableQuantity: line.availableQuantity.toString(),
          leadTimeHours: line.leadTimeHours,
          currency: "KES" as const,
        })),
      })),
      offerCount: offers.length,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
