import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertOfferCapacityLedger, lockOffers } from "./supplier-capacity";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";

export interface SupplierOwnedOfferInput {
  session: ResolvedSupplierSession;
  productId: string;
  supplierSku?: string;
  unitCostMinor: number;
  minimumOrderQtyMilli: number;
  leadTimeHours: number;
  available: boolean;
  availableQuantityMilli: number;
  capacityQuantityMilli?: number;
  coldChainCapable: boolean;
  priceValidUntil: Date;
}

export class SupplierOwnedOfferRejectedError extends Error {
  constructor(message = "Supplier offer is not authorized or eligible") {
    super(message);
    this.name = "SupplierOwnedOfferRejectedError";
  }
}

export async function upsertSupplierOwnedOffer(
  db: PrismaClient,
  input: SupplierOwnedOfferInput,
): Promise<{ offerId: string; created: boolean }> {
  const capacity = input.capacityQuantityMilli ?? input.availableQuantityMilli;
  if (!input.session?.principalId || !input.session.supplierId ||
      !input.session.membership.membershipId || !input.session.membership.capabilities.includes("OFFER_WRITE") ||
      !input.productId.trim() || input.productId.length > 128 ||
      !Number.isSafeInteger(input.unitCostMinor) || input.unitCostMinor <= 0 || input.unitCostMinor > 100_000_000 ||
      !Number.isSafeInteger(input.minimumOrderQtyMilli) || input.minimumOrderQtyMilli <= 0 || input.minimumOrderQtyMilli > 1_000_000_000 ||
      !Number.isInteger(input.leadTimeHours) || input.leadTimeHours < 0 || input.leadTimeHours > 720 ||
      !Number.isSafeInteger(input.availableQuantityMilli) || input.availableQuantityMilli < 0 || input.availableQuantityMilli > 1_000_000_000 ||
      !Number.isSafeInteger(capacity) || capacity < input.availableQuantityMilli || capacity > 1_000_000_000 ||
      !(input.priceValidUntil instanceof Date) || !Number.isFinite(input.priceValidUntil.getTime()) ||
      (input.available && input.availableQuantityMilli <= 0) ||
      (input.supplierSku !== undefined && (typeof input.supplierSku !== "string" ||
        input.supplierSku.trim().length === 0 || input.supplierSku.length > 64))) {
    throw new SupplierOwnedOfferRejectedError("Offer fields or membership capability are invalid");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async tx => {
        // Lock and re-read every authority source in the same transaction as the write.
        const sessionRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommerceSession" WHERE id = ${input.session.id} FOR SHARE`;
        const principalRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommercePrincipal" WHERE id = ${input.session.principalId} FOR UPDATE`;
        const supplierRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Supplier" WHERE id = ${input.session.supplierId} FOR UPDATE`;
        const membershipRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierMembership" WHERE id = ${input.session.membership.membershipId} FOR UPDATE`;
        if (sessionRows.length !== 1 || principalRows.length !== 1 || supplierRows.length !== 1 || membershipRows.length !== 1) {
          throw new SupplierOwnedOfferRejectedError();
        }
        const [commerceSession, principal, supplier, membership] = await Promise.all([
          tx.commerceSession.findUnique({ where: { id: input.session.id },
            select: { id: true, principalId: true, expiresAt: true, revokedAt: true, rotatedAt: true, authenticatedAt: true } }),
          tx.commercePrincipal.findUnique({ where: { id: input.session.principalId },
            select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } }),
          tx.supplier.findUnique({ where: { id: input.session.supplierId },
            select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } }),
          tx.supplierMembership.findUnique({ where: { id: input.session.membership.membershipId },
            select: { id: true, supplierId: true, principalId: true, status: true, expiresAt: true, revokedAt: true, capabilities: true } }),
        ]);
        const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
        const now = clock?.now;
        if (!(now instanceof Date) || !commerceSession || commerceSession.principalId !== input.session.principalId ||
            commerceSession.revokedAt || commerceSession.rotatedAt || commerceSession.expiresAt <= now ||
            commerceSession.authenticatedAt > now || !principal || principal.kind !== "SUPPLIER" || principal.status !== "ACTIVE" ||
            principal.revokedAt || principal.suspendedAt || !supplier || supplier.status !== "APPROVED" ||
            !supplier.foodSafetyVerified || !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
            !membership || membership.supplierId !== supplier.id || membership.principalId !== principal.id ||
            membership.status !== "ACTIVE" || membership.revokedAt || (membership.expiresAt && membership.expiresAt <= now) ||
            !membership.capabilities.includes("OFFER_WRITE") ||
            !input.session.membership.capabilities.includes("OFFER_WRITE")) {
          throw new SupplierOwnedOfferRejectedError("Supplier identity, approval, food-safety evidence or OFFER_WRITE membership is no longer valid");
        }
        if (input.priceValidUntil <= now || input.priceValidUntil.getTime() > now.getTime() + 90 * 24 * 60 * 60 * 1000) {
          throw new SupplierOwnedOfferRejectedError("Offer validity must be within the next 90 days");
        }

        const product = await tx.product.findUnique({ where: { id: input.productId },
          select: { id: true, status: true, requiresColdChain: true } });
        if (!product || product.status !== "ACTIVE" ||
            (product.requiresColdChain && input.available && !input.coldChainCapable)) {
          throw new SupplierOwnedOfferRejectedError("Only active catalogue products may be offered; cold-chain requirements must be met");
        }
        const existing = await tx.supplierProduct.findUnique({
          where: { supplierId_productId: { supplierId: supplier.id, productId: product.id } },
          select: { id: true },
        });
        if (existing) {
          await lockOffers(tx, [existing.id]);
          const ledger = await assertOfferCapacityLedger(tx, existing.id);
          if (ledger.allocated.greaterThan(new Prisma.Decimal(input.availableQuantityMilli).div(1000)) ||
              ledger.allocated.greaterThan(new Prisma.Decimal(capacity).div(1000))) {
            throw new SupplierOwnedOfferRejectedError("Offer cannot be reduced below reserved or committed capacity");
          }
        }
        const data = {
          supplierSku: input.supplierSku?.trim() || null,
          unitCost: new Prisma.Decimal(input.unitCostMinor).div(100),
          currency: "KES",
          minimumOrderQty: new Prisma.Decimal(input.minimumOrderQtyMilli).div(1000),
          leadTimeHours: input.leadTimeHours,
          available: input.available,
          availableQuantity: new Prisma.Decimal(input.availableQuantityMilli).div(1000),
          capacityQuantity: new Prisma.Decimal(capacity).div(1000),
          coldChainCapable: input.coldChainCapable,
          lastAvailabilityConfirmedAt: now,
          priceValidUntil: input.priceValidUntil,
        };
        const offer = existing
          ? await tx.supplierProduct.update({ where: { id: existing.id }, data, select: { id: true } })
          : await tx.supplierProduct.create({ data: { supplierId: supplier.id, productId: product.id, ...data }, select: { id: true } });

        await tx.supplierAuditEvent.create({
          data: { supplierId: supplier.id, principalId: principal.id,
            action: existing ? "SUPPLIER_OFFER_UPDATED" : "SUPPLIER_OFFER_CREATED",
            entityType: "SupplierProduct", entityId: offer.id,
            metadata: { productId: product.id, currency: "KES", unitCostMinor: input.unitCostMinor,
              minimumOrderQtyMilli: input.minimumOrderQtyMilli, leadTimeHours: input.leadTimeHours,
              available: input.available, availableQuantityMilli: input.availableQuantityMilli,
              capacityQuantityMilli: capacity, coldChainCapable: input.coldChainCapable,
              priceValidUntil: input.priceValidUntil.toISOString(), membershipId: membership.id },
            createdAt: now },
        });
        const [finalClock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
        if (!finalClock || input.priceValidUntil <= finalClock.now ||
            !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= finalClock.now) {
          throw new SupplierOwnedOfferRejectedError("Offer validity or supplier evidence expired during update");
        }
        return { offerId: offer.id, created: !existing };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new SupplierOwnedOfferRejectedError("Supplier offer transaction retry limit exceeded");
}
