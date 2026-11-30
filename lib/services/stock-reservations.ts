import { Prisma, PrismaClient } from "@/generated/prisma/client";

export class StockReservationRejectedError extends Error {
  constructor(message = "Stock reservation is not eligible") {
    super(message);
    this.name = "StockReservationRejectedError";
  }
}

/**
 * Internal inventory primitive, not an authorization boundary. It does not
 * authenticate a caller or verify order-line ownership, product or entitlement.
 * Do not expose it as customer or supplier checkout without those controls.
 */
export async function reserveSupplierOrJataStock(
  db: PrismaClient,
  input: { lotId: string; quantityMilli: number; idempotencyKey: string;
    orderLineId?: string; expiresAt: Date; now?: Date },
): Promise<{ reservationId: string; status: "ACTIVE"; quantityMilli: number }> {
  const now = input.now ?? new Date();
  if (!input.lotId.trim() || !input.idempotencyKey.trim() || input.idempotencyKey.length > 128 ||
      !Number.isFinite(now.getTime()) || !Number.isSafeInteger(input.quantityMilli) || input.quantityMilli <= 0 ||
      input.quantityMilli > 1_000_000_000 || !(input.expiresAt instanceof Date) ||
      !Number.isFinite(input.expiresAt.getTime()) || input.expiresAt <= now ||
      input.expiresAt.getTime() > now.getTime() + 30 * 60_000 ||
      (input.orderLineId !== undefined && !input.orderLineId.trim())) {
    throw new StockReservationRejectedError("Reservation inputs are invalid or expiry exceeds 30 minutes");
  }
  const amount = new Prisma.Decimal(input.quantityMilli).div(1000);
  return db.$transaction(async tx => {
    const prior = await tx.stockReservation.findUnique({ where: { idempotencyKey: input.idempotencyKey },
      select: { id: true, lotId: true, orderLineId: true, quantity: true, status: true, expiresAt: true } });
    if (prior) {
      if (prior.lotId !== input.lotId || (prior.orderLineId ?? null) !== (input.orderLineId ?? null) ||
          !prior.quantity.equals(amount) || prior.expiresAt.getTime() !== input.expiresAt.getTime() ||
          (prior.status !== "ACTIVE" && prior.status !== "EXPIRED")) {
        throw new StockReservationRejectedError("Idempotency key was already used for a different or closed reservation");
      }
      if (prior.status === "EXPIRED") throw new StockReservationRejectedError("Prior reservation expired");
      return { reservationId: prior.id, status: "ACTIVE" as const, quantityMilli: input.quantityMilli };
    }
    const lot = await tx.stockLot.findUnique({ where: { id: input.lotId },
      select: { id: true, locationId: true, status: true, stockOwnerType: true,
        quantityAvailable: true, quantityReserved: true, expiryAt: true } });
    if (!lot || lot.status !== "AVAILABLE" || !["JATA", "SUPPLIER"].includes(lot.stockOwnerType) ||
        lot.quantityAvailable.lessThan(amount) || (lot.expiryAt && lot.expiryAt <= input.expiresAt)) {
      throw new StockReservationRejectedError("Lot is not available, classified or valid through reservation expiry");
    }
    const changed = await tx.stockLot.updateMany({
      where: { id: lot.id, status: "AVAILABLE", quantityAvailable: { gte: amount } },
      data: { quantityAvailable: { decrement: amount }, quantityReserved: { increment: amount } },
    });
    if (changed.count !== 1) throw new StockReservationRejectedError("Stock changed during reservation");
    const balance = await tx.stockLot.findUnique({ where: { id: lot.id }, select: { quantityAvailable: true } });
    if (!balance) throw new StockReservationRejectedError("Reserved lot disappeared");
    if (balance.quantityAvailable.equals(0)) {
      await tx.stockLot.update({ where: { id: lot.id }, data: { status: "RESERVED" } });
    }
    const reservation = await tx.stockReservation.create({
      data: { idempotencyKey: input.idempotencyKey, lotId: lot.id, locationId: lot.locationId,
        orderLineId: input.orderLineId ?? null, quantity: amount, expiresAt: input.expiresAt },
      select: { id: true },
    });
    await tx.stockMovement.create({ data: { lotId: lot.id, locationId: lot.locationId,
      type: "RESERVATION", quantity: amount, reference: reservation.id, reason: "Time-bound stock reservation" } });
    return { reservationId: reservation.id, status: "ACTIVE" as const, quantityMilli: input.quantityMilli };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function releaseStockReservation(
  db: PrismaClient,
  input: { reservationId: string; now?: Date },
): Promise<{ reservationId: string; status: "RELEASED" | "EXPIRED"; quantityMilli: number }> {
  const now = input.now ?? new Date();
  if (!input.reservationId.trim() || !Number.isFinite(now.getTime())) throw new StockReservationRejectedError();
  return db.$transaction(async tx => {
    const reservation = await tx.stockReservation.findUnique({ where: { id: input.reservationId },
      select: { id: true, lotId: true, locationId: true, quantity: true, status: true, expiresAt: true } });
    if (!reservation) throw new StockReservationRejectedError("Reservation not found");
    if (reservation.status !== "ACTIVE") {
      if (reservation.status !== "EXPIRED" && reservation.status !== "RELEASED") {
        throw new StockReservationRejectedError("Consumed reservation cannot be released");
      }
      return { reservationId: reservation.id, status: reservation.status,
        quantityMilli: Math.round(Number(reservation.quantity.toString()) * 1000) };
    }
    const expired = reservation.expiresAt <= now;
    const amount = reservation.quantity;
    const lot = await tx.stockLot.findUnique({ where: { id: reservation.lotId },
      select: { id: true, quantityReserved: true, quantityAvailable: true, status: true, expiryAt: true } });
    if (!lot || lot.quantityReserved.lessThan(amount)) throw new StockReservationRejectedError("Reserved balance invariant failed");
    const expiredLot = Boolean(lot.expiryAt && lot.expiryAt <= now) || lot.status === "EXPIRED";
    const restoreToSellable = !expiredLot && (lot.status === "AVAILABLE" || lot.status === "RESERVED");
    await tx.stockLot.update({ where: { id: lot.id },
      data: { quantityReserved: { decrement: amount },
        ...(restoreToSellable ? { quantityAvailable: { increment: amount },
          status: lot.status === "RESERVED" ? "AVAILABLE" : "AVAILABLE" } :
          expiredLot ? { status: "EXPIRED" } : {}) } });
    await tx.stockReservation.update({ where: { id: reservation.id },
      data: { status: expired ? "EXPIRED" : "RELEASED", releasedAt: now } });
    await tx.stockMovement.create({ data: { lotId: lot.id, locationId: reservation.locationId,
      type: "RELEASE", quantity: amount, reference: reservation.id,
      reason: expired ? "Expired reservation released" : "Reservation released" } });
    return { reservationId: reservation.id, status: expired ? "EXPIRED" as const : "RELEASED" as const,
      quantityMilli: Math.round(Number(amount.toString()) * 1000) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
