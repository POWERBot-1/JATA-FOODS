import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

export type StockOwnerClassification =
  | { ownerType: "JATA" }
  | { ownerType: "SUPPLIER"; ownerSupplierId: string };

export type ClassifyStockLotInput = StockOwnerClassification & {
  lotId: string;
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
  now?: Date;
};

export class StockOwnershipRejectedError extends Error {
  constructor(message = "Stock ownership classification is not authorized or eligible") {
    super(message);
    this.name = "StockOwnershipRejectedError";
  }
}

/**
 * Establishes legal stock owner independently from source supplier and physical
 * location custodian. Classification is one-way from UNCLASSIFIED and leaves
 * the lot quarantined; this service never makes inventory sellable.
 */
export async function classifyStockLotOwnership(
  db: PrismaClient,
  input: ClassifyStockLotInput,
): Promise<{ lotId: string; ownerType: "JATA" | "SUPPLIER"; ownerSupplierId: string | null }> {
  const now = input.now ?? new Date();
  if (!input.lotId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now) ||
      (input.ownerType === "SUPPLIER" && (!("ownerSupplierId" in input) || !input.ownerSupplierId.trim()))) {
    throw new StockOwnershipRejectedError("Valid lot, staff session, MFA and owner evidence are required");
  }

  return db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({
      where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new StockOwnershipRejectedError("An active, recently MFA-verified staff session is required");
    }

    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: {
        id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
      },
    });
    if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
        !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt ||
        (actor.role !== "OWNER" && actor.role !== "PROCUREMENT")) {
      throw new StockOwnershipRejectedError();
    }

    const lot = await tx.stockLot.findUnique({
      where: { id: input.lotId },
      select: {
        id: true, supplierId: true, stockOwnerType: true, ownerSupplierId: true,
        status: true, quantityAvailable: true,
        location: { select: { id: true, custodianSupplierId: true } },
      },
    });
    if (!lot || lot.stockOwnerType !== "UNCLASSIFIED" || lot.status !== "QUARANTINE" ||
        lot.quantityAvailable.greaterThan(0) || lot.ownerSupplierId) {
      throw new StockOwnershipRejectedError("Only unclassified, quarantined, unallocated lots may be classified");
    }

    if (input.ownerType === "JATA") {
      if (("ownerSupplierId" in input && input.ownerSupplierId !== undefined) || actor.role !== "OWNER" ||
          lot.location.custodianSupplierId !== null) {
        throw new StockOwnershipRejectedError("JATA ownership requires OWNER approval and JATA-controlled custody");
      }
    } else {
      const owner = await tx.supplier.findUnique({
        where: { id: "ownerSupplierId" in input ? input.ownerSupplierId : "" },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true },
      });
      if (!owner || owner.status !== "APPROVED" || !owner.foodSafetyVerified ||
          !owner.foodSafetyValidUntil || owner.foodSafetyValidUntil <= now) {
        throw new StockOwnershipRejectedError("Supplier stock owner must be approved with current food-safety evidence");
      }
      if (lot.location.custodianSupplierId && lot.location.custodianSupplierId !== owner.id) {
        // Cross-supplier custody is valid only when explicitly represented by a partner hub.
        const location = await tx.inventoryLocation.findUnique({
          where: { id: lot.location.id },
          select: { locationType: true },
        });
        if (!location || location.locationType !== "PARTNER_HUB") {
          throw new StockOwnershipRejectedError("Supplier stock at another supplier's location requires an approved partner hub");
        }
      }
    }

    const updated = await tx.stockLot.update({
      where: { id: lot.id },
      data: {
        stockOwnerType: input.ownerType,
        ownerSupplierId: input.ownerType === "SUPPLIER" && "ownerSupplierId" in input ? input.ownerSupplierId : null,
      },
      select: { id: true, stockOwnerType: true, ownerSupplierId: true },
    });
    await tx.auditEvent.create({
      data: {
        actorId: actor.id,
        action: "STOCK_OWNERSHIP_CLASSIFIED",
        entityType: "StockLot",
        entityId: lot.id,
        metadata: {
          ownerType: input.ownerType,
          ownerSupplierId: updated.ownerSupplierId ?? "",
          sourceSupplierId: lot.supplierId ?? "",
          custodianSupplierId: lot.location.custodianSupplierId ?? "",
          locationId: lot.location.id,
          lotRemainsQuarantined: "true",
        },
        createdAt: now,
      },
    });
    return {
      lotId: updated.id,
      ownerType: updated.stockOwnerType as "JATA" | "SUPPLIER",
      ownerSupplierId: updated.ownerSupplierId,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
