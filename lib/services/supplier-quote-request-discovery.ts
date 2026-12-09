import { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";
import { assertOfferCapacityLedger } from "./supplier-capacity";
import { supplierCanQuoteRequestedQuantity } from "./supplier-quote-offers";

const AVAILABILITY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class SupplierQuoteRequestDiscoveryRejectedError extends Error {
  constructor(message = "Supplier quote request discovery is not authorized") {
    super(message);
    this.name = "SupplierQuoteRequestDiscoveryRejectedError";
  }
}

/**
 * Read-only supplier discovery. Buyer identity/contact and delivery details are
 * deliberately excluded. Capacity and all commercial eligibility are rechecked
 * again in the offer-submission transaction.
 */
export async function listSupplierQuoteRequests(
  db: PrismaClient,
  session: ResolvedSupplierSession,
): Promise<{ requests: Array<{
  requestNumber: string;
  submittedAt: string;
  currency: "KES";
  matchingLineCount: number;
  matchingLines: Array<{
    productName: string;
    productSku: string;
    baseUnit: string;
    quantity: string;
    minimumQty: string;
    supplierUnitPrice: string;
    supplierMinimumOrderQty: string;
    availableQuantity: string;
    remainingCapacity: string;
    leadTimeHours: number | null;
    coldChainRequired: boolean;
  }>;
}>; limit: number }> {
  if (!session?.id || !session.principalId || !session.supplierId ||
      !session.membership.membershipId || !session.membership.capabilities.includes("OFFER_READ")) {
    throw new SupplierQuoteRequestDiscoveryRejectedError();
  }

  return db.$transaction(async tx => {
    // Lock every authority row before reading its current state. FOR SHARE blocks
    // revocation/demotion updates while discovery runs; under PostgreSQL
    // REPEATABLE READ, an update that wins the race makes this transaction abort
    // with a serialization failure rather than exposing a stale membership.
    const sessionRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommerceSession" WHERE id = ${session.id} FOR SHARE`;
    const principalRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommercePrincipal" WHERE id = ${session.principalId} FOR SHARE`;
    const supplierRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Supplier" WHERE id = ${session.supplierId} FOR SHARE`;
    const membershipRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierMembership" WHERE id = ${session.membership.membershipId} FOR SHARE`;
    const [commerceSession, principal, supplier, membership, clock] = await Promise.all([
      tx.commerceSession.findUnique({ where: { id: session.id },
        select: { id: true, principalId: true, assurance: true, expiresAt: true, revokedAt: true, rotatedAt: true, authenticatedAt: true } }),
      tx.commercePrincipal.findUnique({ where: { id: session.principalId },
        select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } }),
      tx.supplier.findUnique({ where: { id: session.supplierId },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } }),
      tx.supplierMembership.findUnique({ where: { id: session.membership.membershipId },
        select: { id: true, supplierId: true, principalId: true, status: true, expiresAt: true,
          revokedAt: true, approvedAt: true, approvalRef: true, capabilities: true } }),
      tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`,
    ]);
    const now = clock?.[0]?.now;
    if (sessionRows.length !== 1 || principalRows.length !== 1 || supplierRows.length !== 1 || membershipRows.length !== 1 ||
        !(now instanceof Date) || !Number.isFinite(now.getTime()) ||
        !commerceSession || commerceSession.principalId !== session.principalId ||
        commerceSession.assurance !== session.assurance || commerceSession.revokedAt ||
        commerceSession.rotatedAt || commerceSession.expiresAt <= now || commerceSession.authenticatedAt > now ||
        !principal || principal.kind !== "SUPPLIER" || principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt ||
        !supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
        !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
        !membership || membership.supplierId !== supplier.id || membership.principalId !== principal.id ||
        membership.status !== "ACTIVE" || membership.revokedAt || !membership.approvedAt ||
        membership.approvedAt > now || !membership.approvalRef?.trim() ||
        (membership.expiresAt && membership.expiresAt <= now) ||
        !membership.capabilities.includes("OFFER_READ")) {
      throw new SupplierQuoteRequestDiscoveryRejectedError();
    }

    const supplierProducts = await tx.supplierProduct.findMany({
      where: { supplierId: supplier.id, product: { status: "ACTIVE" } },
      select: { id: true, productId: true, unitCost: true, currency: true, available: true,
        availableQuantity: true, capacityQuantity: true, allocatedQuantity: true,
        minimumOrderQty: true, leadTimeHours: true, coldChainCapable: true,
        lastAvailabilityConfirmedAt: true, priceValidUntil: true,
        product: { select: { requiresColdChain: true } } },
      take: 500,
    });
    const offersByProduct = new Map(supplierProducts.map(offer => [offer.productId, offer]));
    if (!offersByProduct.size) return { requests: [], limit: 50 };

    const requests = await tx.buyerQuoteRequest.findMany({
      where: {
        status: { in: ["SUBMITTED", "UNDER_REVIEW"] },
        currency: "KES",
        supplierOffers: { none: { supplierId: supplier.id } },
        lines: { some: { productId: { in: [...offersByProduct.keys()] }, currency: "KES" } },
      },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
      take: 100,
      select: {
        requestNumber: true, submittedAt: true, currency: true,
        lines: { where: { productId: { in: [...offersByProduct.keys()] }, currency: "KES" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { productId: true, productName: true, productSku: true, baseUnit: true,
            quantity: true, minimumQty: true, currency: true, product: { select: { status: true, requiresColdChain: true } } } },
      },
    });

    const capacityByOffer = new Map<string, Prisma.Decimal>();
    for (const offer of supplierProducts) {
      try {
        const ledger = await assertOfferCapacityLedger(tx, offer.id);
        capacityByOffer.set(offer.id, ledger.remaining);
      } catch {
        // A broken capacity ledger must never be advertised as quotable.
      }
    }

    const result = [];
    for (const request of requests) {
      const matchingLines = [];
      for (const line of request.lines) {
        const offer = offersByProduct.get(line.productId);
        if (!offer || line.product.status !== "ACTIVE" || line.currency !== "KES") continue;
        const remaining = capacityByOffer.get(offer.id);
        if (!remaining) continue;
        const eligible = supplierCanQuoteRequestedQuantity({
          available: offer.available,
          currency: offer.currency,
          availableQuantity: offer.availableQuantity,
          remainingCapacity: remaining,
          minimumOrderQty: offer.minimumOrderQty,
          requestedQuantity: line.quantity,
          priceValidUntil: offer.priceValidUntil,
          lastAvailabilityConfirmedAt: offer.lastAvailabilityConfirmedAt,
          coldChainCapable: offer.coldChainCapable,
          requiresColdChain: line.product.requiresColdChain,
          validUntil: new Date(now.getTime() + AVAILABILITY_MAX_AGE_MS),
          now,
        });
        if (!eligible) continue;
        matchingLines.push({
          productName: line.productName,
          productSku: line.productSku,
          baseUnit: line.baseUnit,
          quantity: line.quantity.toString(),
          minimumQty: line.minimumQty.toString(),
          supplierUnitPrice: offer.unitCost.toFixed(2),
          supplierMinimumOrderQty: offer.minimumOrderQty.toString(),
          availableQuantity: offer.availableQuantity.toString(),
          remainingCapacity: remaining.toString(),
          leadTimeHours: offer.leadTimeHours,
          coldChainRequired: line.product.requiresColdChain,
        });
      }
      if (matchingLines.length) result.push({
        requestNumber: request.requestNumber,
        submittedAt: request.submittedAt.toISOString(),
        currency: "KES" as const,
        matchingLineCount: matchingLines.length,
        matchingLines,
      });
      if (result.length >= 50) break;
    }
    return { requests: result, limit: 50 };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
