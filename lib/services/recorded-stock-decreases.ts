import { Prisma } from "@/generated/prisma/client";

type LotBalance = { id: string; locationId: string; quantityReceived: Prisma.Decimal;
  quantityAvailable: Prisma.Decimal; quantityReserved: Prisma.Decimal };

/**
 * One-sided check only: this service's ADJUSTMENT movements are positive
 * decreases. Non-positive or differently located legacy adjustments are
 * ambiguous and fail closed. Lower totals are allowed because a release may
 * intentionally not restore sellable stock. This cannot prove conservation:
 * other movement types, consumption, missing history and privileged writes are
 * not accounted for. Mutation callers must hold the lot lock; only cooperating
 * writers are serialized by it.
 */
export async function hasRecordedDecreaseMismatch(tx: Prisma.TransactionClient, lot: LotBalance): Promise<boolean> {
  const [adjustments, ambiguous] = await Promise.all([
    tx.stockMovement.aggregate({ where: { lotId: lot.id, type: "ADJUSTMENT" }, _sum: { quantity: true } }),
    tx.stockMovement.count({ where: { lotId: lot.id, type: "ADJUSTMENT", OR: [
      { quantity: { lte: 0 } }, { locationId: { not: lot.locationId } },
    ] } }),
  ]);
  const decrease = adjustments._sum.quantity ?? new Prisma.Decimal(0);
  return !lot.quantityReceived.isFinite() || !lot.quantityAvailable.isFinite() || !lot.quantityReserved.isFinite() ||
    !decrease.isFinite() || ambiguous > 0 ||
    lot.quantityAvailable.add(lot.quantityReserved).add(decrease).greaterThan(lot.quantityReceived);
}
