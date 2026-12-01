import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";

export type StockOwnerClassification =
  | { ownerType: "JATA" }
  | { ownerType: "SUPPLIER"; ownerSupplierId: string };

export type ClassifyStockLotInput = StockOwnerClassification & {
  lotId: string;
  authorization: StaffAuthorization;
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
  if (!input.lotId.trim() || !["JATA", "SUPPLIER"].includes(input.ownerType) ||
      (input.ownerType === "SUPPLIER" && (!("ownerSupplierId" in input) || !input.ownerSupplierId.trim()))) {
    throw new StockOwnershipRejectedError("Valid lot, staff session, MFA and owner evidence are required");
  }

  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "STOCK_OWNERSHIP");
    const now = actor.checkedAt;
    await tx.$queryRaw`SELECT l.id FROM "StockLot" l JOIN "InventoryLocation" loc ON loc.id = l."locationId"
      WHERE l.id = ${input.lotId} FOR UPDATE OF l FOR SHARE OF loc`;

    const lot = await tx.stockLot.findUnique({
      where: { id: input.lotId },
      select: {
        id: true, supplierId: true, stockOwnerType: true, ownerSupplierId: true,
        status: true, quantityAvailable: true, quantityReserved: true,
        location: { select: { id: true, custodianSupplierId: true } },
      },
    });
    if (!lot || lot.stockOwnerType !== "UNCLASSIFIED" || lot.status !== "QUARANTINE" ||
        !lot.quantityAvailable.equals(0) || !lot.quantityReserved.equals(0) || lot.ownerSupplierId) {
      throw new StockOwnershipRejectedError("Only unclassified, quarantined, unallocated lots may be classified");
    }

    let supplierValidUntil: Date | null = null;
    if (input.ownerType === "JATA") {
      if (("ownerSupplierId" in input && input.ownerSupplierId !== undefined) || actor.role !== "OWNER" ||
          lot.location.custodianSupplierId !== null) {
        throw new StockOwnershipRejectedError("JATA ownership requires OWNER approval and JATA-controlled custody");
      }
    } else {
      await tx.$queryRaw`SELECT id FROM "Supplier" WHERE id = ${input.ownerSupplierId} FOR SHARE`;
      const owner = await tx.supplier.findUnique({
        where: { id: "ownerSupplierId" in input ? input.ownerSupplierId : "" },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true },
      });
      if (!owner || owner.status !== "APPROVED" || !owner.foodSafetyVerified ||
          !owner.foodSafetyValidUntil || owner.foodSafetyValidUntil <= now) {
        throw new StockOwnershipRejectedError("Supplier stock owner must be approved with current food-safety evidence");
      }
      supplierValidUntil = owner.foodSafetyValidUntil;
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
        actorId: actor.staffUserId,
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
    const finalNow = await assertStaffAuthorizationFresh(tx, actor);
    if (supplierValidUntil && supplierValidUntil <= finalNow) throw new StockOwnershipRejectedError("Supplier evidence expired during classification");
    return {
      lotId: updated.id,
      ownerType: updated.stockOwnerType as "JATA" | "SUPPLIER",
      ownerSupplierId: updated.ownerSupplierId,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
