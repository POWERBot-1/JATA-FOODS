import { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { BuyerAuthorization } from "./buyer-authorization";
import { assertBuyerAuthorizationFresh, requireLockedBuyer } from "./buyer-authorization-transaction";
import { hasRecordedDecreaseMismatch } from "./recorded-stock-decreases";

export class StockReservationRejectedError extends Error {
  constructor(message = "Stock reservation is not eligible") { super(message); this.name = "StockReservationRejectedError"; }
}

async function lockOrderLine(tx: Prisma.TransactionClient, lineId: string, buyerId: string) {
  // Lock the line against quantity changes and other allocations; lock order,
  // site and product against cancellation, tenant changes and deactivation.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT l.id FROM "OrderLine" l
    JOIN "CustomerOrder" o ON o.id = l."orderId"
    JOIN "DeliverySite" s ON s.id = o."deliverySiteId"
    JOIN "Product" p ON p.id = l."productId"
    WHERE l.id = ${lineId} AND o."buyerId" = ${buyerId}
    FOR UPDATE OF l FOR SHARE OF o, s, p`;
  if (rows.length !== 1) throw new StockReservationRejectedError("Order line is not authorized");
  const line = await tx.orderLine.findUnique({ where: { id: lineId }, select: { id: true, productId: true,
    quantity: true, fulfilmentMode: true, product: { select: { status: true, requiresColdChain: true } },
    order: { select: { id: true, buyerId: true, status: true, deliverySite: { select: { buyerId: true, isActive: true } } } } } });
  if (!line || line.order.buyerId !== buyerId || line.order.deliverySite.buyerId !== buyerId ||
      !line.order.deliverySite.isActive || !line.quantity.greaterThan(0)) throw new StockReservationRejectedError("Order line is not authorized");
  return line;
}

async function lockLot(tx: Prisma.TransactionClient, lotId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT l.id FROM "StockLot" l JOIN "Product" p ON p.id = l."productId"
    JOIN "InventoryLocation" loc ON loc.id = l."locationId"
    WHERE l.id = ${lotId} FOR UPDATE OF l FOR SHARE OF p, loc`;
  if (rows.length !== 1) throw new StockReservationRejectedError("Stock lot is unavailable");
  return tx.stockLot.findUniqueOrThrow({ where: { id: lotId }, select: {
    id: true, productId: true, locationId: true, stockOwnerType: true, ownerSupplierId: true,
    status: true, quantityReceived: true, quantityAvailable: true, quantityReserved: true,
    qualityReleasedAt: true, qualityReleasedByStaffUserId: true, qualityReleaseReference: true,
    expiryAt: true, temperatureC: true,
    product: { select: { status: true, requiresColdChain: true } },
    location: { select: { isActive: true, custodianSupplierId: true } },
  } });
}

type LockedLot = Awaited<ReturnType<typeof lockLot>>;
function assertEligibleLot(lot: LockedLot, productId: string, expiresAt: Date, now: Date, replay = false) {
  if (lot.productId !== productId || lot.product.status !== "ACTIVE" || !lot.location.isActive ||
      lot.location.custodianSupplierId !== null || lot.stockOwnerType !== "JATA" || lot.ownerSupplierId !== null ||
      !lot.qualityReleasedAt || lot.qualityReleasedAt > now || !lot.qualityReleasedByStaffUserId?.trim() || !lot.qualityReleaseReference?.trim() ||
      (lot.product.requiresColdChain && lot.temperatureC === null) ||
      (lot.status !== "AVAILABLE" && !(replay && lot.status === "RESERVED")) ||
      (lot.expiryAt && lot.expiryAt <= expiresAt) || lot.quantityReceived.lessThanOrEqualTo(0) ||
      lot.quantityAvailable.lessThan(0) || lot.quantityReserved.lessThan(0) ||
      lot.quantityAvailable.add(lot.quantityReserved).greaterThan(lot.quantityReceived)) {
    throw new StockReservationRejectedError("Stock ownership, custody, quality or availability is ineligible");
  }
}

type LedgerLot = Pick<LockedLot, "id" | "productId" | "locationId" | "quantityReceived" | "quantityAvailable" | "quantityReserved">;

/** Caller must hold the lot row lock. Expired holds are allowed only during release. */
export async function assertLotLedger(tx: Prisma.TransactionClient, lot: LedgerLot, allocationTime?: Date) {
  const rows = await tx.stockReservation.findMany({ where: { lotId: lot.id, status: "ACTIVE" }, select: {
    id: true, quantity: true, locationId: true, tenantId: true, buyerId: true, principalId: true, expiresAt: true,
    tenant: { select: { buyerId: true } },
    orderLine: { select: { productId: true, fulfilmentMode: true, order: { select: { buyerId: true } } } },
  } });
  const total = rows.reduce((sum, row) => sum.add(row.quantity), new Prisma.Decimal(0));
  if (!lot.quantityReceived.isFinite() || !lot.quantityAvailable.isFinite() || !lot.quantityReserved.isFinite() ||
      !lot.quantityReceived.greaterThan(0) || lot.quantityAvailable.lessThan(0) || lot.quantityReserved.lessThan(0) ||
      lot.quantityAvailable.add(lot.quantityReserved).greaterThan(lot.quantityReceived) ||
      !total.equals(lot.quantityReserved) || rows.some(row => !row.quantity.greaterThan(0) ||
      row.locationId !== lot.locationId || !row.tenantId || !row.buyerId || !row.principalId ||
      !row.tenant || row.tenant.buyerId !== row.buyerId || !row.orderLine ||
      row.orderLine.order.buyerId !== row.buyerId || row.orderLine.productId !== lot.productId ||
      row.orderLine.fulfilmentMode !== "JATA_STOCK" || (allocationTime && row.expiresAt <= allocationTime))) {
    throw new StockReservationRejectedError("Stock reservation ledger does not reconcile or contains an expired active reservation");
  }
}

/** Caller holds the order-line row lock, which serializes allocations across lots. */
async function assertLineLedger(tx: Prisma.TransactionClient, line: Awaited<ReturnType<typeof lockOrderLine>>,
  tenantId: string, buyerId: string, allocationTime?: Date) {
  const rows = await tx.stockReservation.findMany({ where: { orderLineId: line.id, status: { in: ["ACTIVE", "CONSUMED"] } },
    select: { quantity: true, status: true, expiresAt: true, locationId: true, tenantId: true, buyerId: true, principalId: true,
      lot: { select: { productId: true, locationId: true } } } });
  const total = rows.reduce((sum, row) => sum.add(row.quantity), new Prisma.Decimal(0));
  if (total.greaterThan(line.quantity) || rows.some(row => !row.quantity.greaterThan(0) ||
      row.tenantId !== tenantId || row.buyerId !== buyerId || !row.principalId ||
      row.locationId !== row.lot.locationId || row.lot.productId !== line.productId ||
      (allocationTime && row.status === "ACTIVE" && row.expiresAt <= allocationTime))) {
    throw new StockReservationRejectedError("Order line reservation ledger does not reconcile");
  }
  return total;
}

/**
 * Customer reservation primitive. This intentionally permits only quality-
 * released JATA stock for an authenticated buyer's own JATA_STOCK order line.
 * Supplier-owned stock is denied until explicit supplier fulfilment rights exist.
 * No HTTP route, identity provider or customer checkout is enabled here.
 */
export async function reserveSupplierOrJataStock(
  db: PrismaClient,
  input: { authorization: BuyerAuthorization; tenantId: string; lotId: string; quantityMilli: number;
    idempotencyKey: string; orderLineId: string; expiresAt: Date },
): Promise<{ reservationId: string; status: "ACTIVE"; quantityMilli: number }> {
  if (!input?.tenantId?.trim() || !input.lotId?.trim() || !input.orderLineId?.trim() ||
      !input.idempotencyKey?.trim() || input.idempotencyKey.length > 128 ||
      !Number.isSafeInteger(input.quantityMilli) || input.quantityMilli <= 0 || input.quantityMilli > 1_000_000_000 ||
      !(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime())) throw new StockReservationRejectedError();
  const amount = new Prisma.Decimal(input.quantityMilli).div(1000);
  return db.$transaction(async tx => {
    const actor = await requireLockedBuyer(tx, input.authorization, input.tenantId, "ORDER_SUBMIT");
    if (input.expiresAt <= actor.checkedAt || input.expiresAt.getTime() > actor.checkedAt.getTime() + 30 * 60_000) {
      throw new StockReservationRejectedError("Reservation expiry is invalid");
    }
    const line = await lockOrderLine(tx, input.orderLineId, actor.tenant.buyerId);
    if (line.fulfilmentMode !== "JATA_STOCK" || line.product.status !== "ACTIVE" ||
        !["CONFIRMED", "AWAITING_PAYMENT", "PAID"].includes(line.order.status)) {
      throw new StockReservationRejectedError("Order line is not eligible for JATA stock");
    }
    await tx.$queryRaw`SELECT id FROM "StockReservation" WHERE "idempotencyKey" = ${input.idempotencyKey} FOR UPDATE`;
    const prior = await tx.stockReservation.findUnique({ where: { idempotencyKey: input.idempotencyKey },
      select: { id: true, lotId: true, orderLineId: true, tenantId: true, buyerId: true, principalId: true,
        quantity: true, status: true, expiresAt: true } });
    if (prior && (prior.lotId !== input.lotId || prior.orderLineId !== line.id || prior.tenantId !== actor.tenant.id ||
        prior.buyerId !== actor.tenant.buyerId || prior.principalId !== actor.principal.id ||
        !prior.quantity.equals(amount) || prior.expiresAt.getTime() !== input.expiresAt.getTime() || prior.status !== "ACTIVE")) {
      throw new StockReservationRejectedError("Idempotency key conflicts with a prior reservation");
    }
    const lot = await lockLot(tx, input.lotId);
    const now = await assertBuyerAuthorizationFresh(tx, actor);
    if (input.expiresAt <= now) throw new StockReservationRejectedError("Reservation expired");
    assertEligibleLot(lot, line.productId, input.expiresAt, now, Boolean(prior));
    await assertLotLedger(tx, lot, now);
    if (await hasRecordedDecreaseMismatch(tx, lot)) {
      throw new StockReservationRejectedError("Lot balance conflicts with recorded stock decreases");
    }
    const alreadyAllocated = await assertLineLedger(tx, line, actor.tenant.id, actor.tenant.buyerId, now);
    if (prior) {
      const finalNow = await assertBuyerAuthorizationFresh(tx, actor);
      if (input.expiresAt <= finalNow || (lot.expiryAt && lot.expiryAt <= finalNow)) throw new StockReservationRejectedError("Reservation expired");
      await assertLotLedger(tx, lot, finalNow);
      await assertLineLedger(tx, line, actor.tenant.id, actor.tenant.buyerId, finalNow);
      return { reservationId: prior.id, status: "ACTIVE" as const, quantityMilli: input.quantityMilli };
    }
    if (alreadyAllocated.add(amount).greaterThan(line.quantity)) {
      throw new StockReservationRejectedError("Reservation exceeds the order line quantity");
    }
    const changed = await tx.stockLot.updateMany({ where: { id: lot.id, status: "AVAILABLE", stockOwnerType: "JATA",
      quantityAvailable: { gte: amount } }, data: { quantityAvailable: { decrement: amount }, quantityReserved: { increment: amount } } });
    if (changed.count !== 1) throw new StockReservationRejectedError("Stock changed during reservation");
    if (lot.quantityAvailable.equals(amount)) await tx.stockLot.update({ where: { id: lot.id }, data: { status: "RESERVED" } });
    const reservation = await tx.stockReservation.create({ data: { idempotencyKey: input.idempotencyKey, lotId: lot.id,
      locationId: lot.locationId, orderLineId: line.id, tenantId: actor.tenant.id, buyerId: actor.tenant.buyerId,
      principalId: actor.principal.id, quantity: amount, expiresAt: input.expiresAt }, select: { id: true } });
    await tx.stockMovement.create({ data: { lotId: lot.id, locationId: lot.locationId, type: "RESERVATION",
      quantity: amount, reference: reservation.id, reason: "Buyer-authorized time-bound reservation" } });
    await tx.auditEvent.create({ data: { action: "BUYER_STOCK_RESERVED", entityType: "StockReservation", entityId: reservation.id,
      metadata: { tenantId: actor.tenant.id, buyerId: actor.tenant.buyerId, principalId: actor.principal.id,
        membershipId: actor.membership.id, membershipVersion: actor.membership.version, orderId: line.order.id,
        orderLineId: line.id, lotId: lot.id, quantityMilli: input.quantityMilli } } });
    const finalNow = await assertBuyerAuthorizationFresh(tx, actor);
    if (input.expiresAt <= finalNow || (lot.expiryAt && lot.expiryAt <= finalNow)) throw new StockReservationRejectedError("Reservation expired");
    await assertLineLedger(tx, line, actor.tenant.id, actor.tenant.buyerId, finalNow);
    const expiredOnLot = await tx.stockReservation.count({ where: { lotId: lot.id, status: "ACTIVE", expiresAt: { lte: finalNow } } });
    if (expiredOnLot) throw new StockReservationRejectedError("Stock reservation ledger contains an expired active reservation");
    return { reservationId: reservation.id, status: "ACTIVE" as const, quantityMilli: input.quantityMilli };
  });
}

/** Only an authorized member of the owning tenant may release a bound reservation. */
export async function releaseStockReservation(
  db: PrismaClient,
  input: { authorization: BuyerAuthorization; tenantId: string; reservationId: string },
): Promise<{ reservationId: string; status: "RELEASED" | "EXPIRED"; quantityMilli: number }> {
  if (!input?.tenantId?.trim() || !input.reservationId?.trim()) throw new StockReservationRejectedError();
  return db.$transaction(async tx => {
    const actor = await requireLockedBuyer(tx, input.authorization, input.tenantId, "ORDER_SUBMIT");
    const initial = await tx.stockReservation.findUnique({ where: { id: input.reservationId },
      select: { orderLineId: true, tenantId: true, buyerId: true } });
    if (!initial?.orderLineId || initial.tenantId !== actor.tenant.id || initial.buyerId !== actor.tenant.buyerId) {
      throw new StockReservationRejectedError("Reservation is not authorized");
    }
    const line = await lockOrderLine(tx, initial.orderLineId, actor.tenant.buyerId);
    await tx.$queryRaw`SELECT id FROM "StockReservation" WHERE id = ${input.reservationId} FOR UPDATE`;
    const reservation = await tx.stockReservation.findUniqueOrThrow({ where: { id: input.reservationId },
      select: { id: true, lotId: true, locationId: true, quantity: true, status: true, expiresAt: true,
        tenantId: true, buyerId: true, orderLineId: true } });
    if (reservation.tenantId !== actor.tenant.id || reservation.buyerId !== actor.tenant.buyerId ||
        reservation.orderLineId !== initial.orderLineId) throw new StockReservationRejectedError("Reservation is not authorized");
    const quantityMilli = Number(reservation.quantity.mul(1000).toString());
    if (reservation.status !== "ACTIVE") {
      if (reservation.status !== "EXPIRED" && reservation.status !== "RELEASED") throw new StockReservationRejectedError("Consumed reservation cannot be released");
      await assertBuyerAuthorizationFresh(tx, actor);
      return { reservationId: reservation.id, status: reservation.status, quantityMilli };
    }
    const lot = await lockLot(tx, reservation.lotId);
    await assertLotLedger(tx, lot);
    await assertLineLedger(tx, line, actor.tenant.id, actor.tenant.buyerId);
    if (lot.locationId !== reservation.locationId || lot.quantityReserved.lessThan(reservation.quantity)) throw new StockReservationRejectedError("Reserved balance invariant failed");
    const now = await assertBuyerAuthorizationFresh(tx, actor);
    const expired = reservation.expiresAt <= now;
    const expiredLot = Boolean(lot.expiryAt && lot.expiryAt <= now) || lot.status === "EXPIRED";
    const restore = !expiredLot && (lot.status === "AVAILABLE" || lot.status === "RESERVED") &&
      lot.stockOwnerType === "JATA" && lot.ownerSupplierId === null && lot.location.isActive &&
      lot.location.custodianSupplierId === null && lot.product.status === "ACTIVE" &&
      Boolean(lot.qualityReleasedAt && lot.qualityReleasedAt <= now &&
        lot.qualityReleasedByStaffUserId?.trim() && lot.qualityReleaseReference?.trim()) &&
      (!lot.product.requiresColdChain || lot.temperatureC !== null);
    // A non-restoring release is still a safety action. A release that would
    // add sellable stock must first pass the one-sided recorded-decrease bound.
    if (restore && await hasRecordedDecreaseMismatch(tx, lot)) {
      throw new StockReservationRejectedError("Lot balance conflicts with recorded stock decreases");
    }
    await tx.stockLot.update({ where: { id: lot.id }, data: { quantityReserved: { decrement: reservation.quantity },
      ...(restore ? { quantityAvailable: { increment: reservation.quantity }, status: "AVAILABLE" as const } : expiredLot ? { status: "EXPIRED" as const } : {}) } });
    await tx.stockReservation.update({ where: { id: reservation.id }, data: { status: expired ? "EXPIRED" : "RELEASED", releasedAt: now } });
    await tx.stockMovement.create({ data: { lotId: lot.id, locationId: lot.locationId, type: "RELEASE", quantity: reservation.quantity,
      reference: reservation.id, reason: expired ? "Expired reservation released" : "Reservation released" } });
    await tx.auditEvent.create({ data: { action: "BUYER_STOCK_RESERVATION_RELEASED", entityType: "StockReservation", entityId: reservation.id,
      metadata: { tenantId: actor.tenant.id, buyerId: actor.tenant.buyerId, principalId: actor.principal.id,
        membershipId: actor.membership.id, lotId: lot.id, quantityMilli, restoredToSellable: restore } } });
    const finalNow = await assertBuyerAuthorizationFresh(tx, actor);
    if ((!expired && reservation.expiresAt <= finalNow) || (restore && lot.expiryAt && lot.expiryAt <= finalNow)) {
      throw new StockReservationRejectedError("Reservation or sellable lot expired during release");
    }
    return { reservationId: reservation.id, status: expired ? "EXPIRED" as const : "RELEASED" as const, quantityMilli };
  });
}
