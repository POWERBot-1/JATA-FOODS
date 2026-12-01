import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, databaseClock, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { requireVerifiedPayment } from "./payment-evidence";

export class SupplierCapacityRejectedError extends Error {
  constructor(message = "Supplier capacity is inconsistent or unavailable") { super(message); this.name = "SupplierCapacityRejectedError"; }
}

const ZERO = new Prisma.Decimal(0);
const OPEN = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"];
const COMMITTED = ["ACKNOWLEDGED", "PARTIALLY_RECEIVED", "RECEIVED"];

/** Must be called after locking the SupplierProduct row FOR UPDATE or FOR SHARE. */
export async function inspectOfferCapacity(tx: Prisma.TransactionClient, offerId: string) {
  const offer = await tx.supplierProduct.findUnique({ where: { id: offerId }, select: { id: true, supplierId: true,
    productId: true, availableQuantity: true, capacityQuantity: true, allocatedQuantity: true } });
  if (!offer) throw new SupplierCapacityRejectedError("Supplier offer is missing");
  const holds = await tx.supplierCapacityReservation.findMany({ where: { supplierProductId: offerId },
    select: { id: true, quantity: true, status: true, expiresAt: true, committedAt: true, releasedAt: true,
      purchaseOrderId: true, purchaseOrder: { select: { supplierId: true, status: true } } } });
  const lines = await tx.purchaseOrderLine.findMany({ where: { OR: [
    { supplierProductId: offerId },
    // Legacy lines without an offer link still consume/claim this supplier's
    // product and must not disappear from the reconciliation picture.
    { supplierProductId: null, productId: offer.productId, purchaseOrder: { supplierId: offer.supplierId } },
  ] },
    select: { id: true, purchaseOrderId: true, supplierProductId: true, productId: true, quantity: true,
      purchaseOrder: { select: { supplierId: true, status: true } } } });
  const issues: string[] = [];
  let reserved = ZERO, committed = ZERO, released = ZERO;
  for (const hold of holds) {
    if (!hold.quantity.greaterThan(0) || hold.purchaseOrder.supplierId !== offer.supplierId) issues.push(`HOLD_INVALID:${hold.id}`);
    if (hold.status === "RESERVED") {
      reserved = reserved.add(hold.quantity);
      if (!OPEN.includes(hold.purchaseOrder.status) || hold.committedAt || hold.releasedAt) issues.push(`HOLD_STATE:${hold.id}`);
    } else if (hold.status === "COMMITTED") {
      committed = committed.add(hold.quantity);
      if (!COMMITTED.includes(hold.purchaseOrder.status) || !hold.committedAt || hold.releasedAt) issues.push(`HOLD_STATE:${hold.id}`);
    } else {
      released = released.add(hold.quantity);
      if (hold.purchaseOrder.status !== "CANCELLED" || !hold.releasedAt || hold.committedAt) issues.push(`HOLD_STATE:${hold.id}`);
    }
    const relevant = lines.filter(line => line.purchaseOrderId === hold.purchaseOrderId);
    const total = relevant.reduce((sum, line) => sum.add(line.quantity), ZERO);
    if (relevant.length === 0 || !total.equals(hold.quantity) || relevant.some(line =>
      line.supplierProductId !== offerId || line.productId !== offer.productId ||
      line.purchaseOrder.supplierId !== offer.supplierId || !line.quantity.greaterThan(0))) {
      issues.push(`HOLD_LINE_MISMATCH:${hold.id}`);
    }
  }
  for (const line of lines) {
    if (!holds.some(hold => hold.purchaseOrderId === line.purchaseOrderId)) issues.push(`MISSING_HOLD:${line.id}`);
  }
  if (!offer.allocatedQuantity.equals(reserved.add(committed))) issues.push(`ALLOCATED_MISMATCH:${offerId}`);
  const ceiling = offer.capacityQuantity === null || offer.availableQuantity.lessThan(offer.capacityQuantity)
    ? offer.availableQuantity : offer.capacityQuantity;
  if (offer.availableQuantity.lessThan(0) || (offer.capacityQuantity && offer.capacityQuantity.lessThan(0)) ||
      offer.allocatedQuantity.lessThan(0) || offer.allocatedQuantity.greaterThan(ceiling)) issues.push(`CAPACITY_NEGATIVE:${offerId}`);
  return { offerId, reserved, committed, released, allocated: offer.allocatedQuantity,
    remaining: ceiling.sub(offer.allocatedQuantity), issues: [...new Set(issues)].sort() };
}

export async function assertOfferCapacityLedger(tx: Prisma.TransactionClient, offerId: string) {
  const report = await inspectOfferCapacity(tx, offerId);
  if (report.issues.length) throw new SupplierCapacityRejectedError(`Supplier capacity reconciliation blocked: ${report.issues.join(", ")}`);
  return report;
}

/** Lock offer rows in sorted order across every capacity writer. */
export async function lockOffers(tx: Prisma.TransactionClient, ids: string[]) {
  for (const id of [...new Set(ids)].sort()) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierProduct" WHERE id = ${id} FOR UPDATE`;
    if (rows.length !== 1) throw new SupplierCapacityRejectedError("Supplier offer is missing");
  }
}

/** Staff-only, read-only reconciliation. It never repairs a counter or hold. */
export async function reconcileSupplierCapacity(db: PrismaClient, authorization: StaffAuthorization, offerId: string) {
  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, authorization, "CAPACITY_MANAGE");
    await lockOffers(tx, [offerId]);
    const report = await inspectOfferCapacity(tx, offerId);
    await assertStaffAuthorizationFresh(tx, actor);
    return { offerId: report.offerId, reserved: report.reserved.toFixed(3), committed: report.committed.toFixed(3),
      released: report.released.toFixed(3), allocated: report.allocated.toFixed(3), remaining: report.remaining.toFixed(3),
      status: report.issues.length ? "BLOCKED" as const : "OK" as const, issues: report.issues };
  });
}

/** Cancellation and expiry are possible only before approval/sending/acceptance. */
export async function closeDraftCapacity(db: PrismaClient, input: { authorization: StaffAuthorization;
  purchaseOrderId: string; action: "CANCEL" | "EXPIRE" }) {
  if (!input?.purchaseOrderId?.trim() || !["CANCEL", "EXPIRE"].includes(input.action)) throw new SupplierCapacityRejectedError();
  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "CAPACITY_MANAGE");
    const [po] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT id, status::text AS status FROM "PurchaseOrder" WHERE id = ${input.purchaseOrderId} FOR UPDATE`;
    if (!po || po.status !== "DRAFT") throw new SupplierCapacityRejectedError("Only a DRAFT purchase order can release capacity");
    const holds = await tx.supplierCapacityReservation.findMany({ where: { purchaseOrderId: po.id },
      select: { id: true, supplierProductId: true, quantity: true, status: true, expiresAt: true } });
    if (!holds.length || holds.some(hold => hold.status !== "RESERVED")) throw new SupplierCapacityRejectedError("Draft capacity holds are missing or terminal");
    await lockOffers(tx, holds.map(hold => hold.supplierProductId));
    for (const hold of holds) await assertOfferCapacityLedger(tx, hold.supplierProductId);
    const now = await assertStaffAuthorizationFresh(tx, actor);
    if (input.action === "EXPIRE" && holds.some(hold => hold.expiresAt > now)) throw new SupplierCapacityRejectedError("Capacity hold is not expired");
    for (const hold of holds) {
      const changed = await tx.supplierProduct.updateMany({ where: { id: hold.supplierProductId, allocatedQuantity: { gte: hold.quantity } },
        data: { allocatedQuantity: { decrement: hold.quantity } } });
      if (changed.count !== 1) throw new SupplierCapacityRejectedError("Capacity counter changed");
      await tx.supplierCapacityReservation.update({ where: { id: hold.id }, data: {
        status: input.action === "EXPIRE" ? "EXPIRED" : "RELEASED", releasedAt: now } });
    }
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "CANCELLED" } });
    await tx.auditEvent.create({ data: { actorId: actor.staffUserId, action: `SUPPLIER_CAPACITY_${input.action === "EXPIRE" ? "EXPIRED" : "CANCELLED"}`,
      entityType: "PurchaseOrder", entityId: po.id, metadata: { holdIds: holds.map(hold => hold.id), staffVersion: actor.staffVersion } } });
    await assertStaffAuthorizationFresh(tx, actor);
    return { purchaseOrderId: po.id, status: "CANCELLED" as const };
  });
}

/** Caller locks the PO first and updates its status in the same transaction. */
export async function commitPurchaseOrderCapacity(tx: Prisma.TransactionClient, purchaseOrderId: string, now: Date) {
  const holds = await tx.supplierCapacityReservation.findMany({ where: { purchaseOrderId },
    select: { id: true, supplierProductId: true, quantity: true, status: true, expiresAt: true } });
  const po = await tx.purchaseOrder.findUnique({ where: { id: purchaseOrderId }, select: { supplierId: true,
    customerOrderId: true, lines: { select: { id: true, productId: true, quantity: true, receivedQuantity: true,
      supplierProductId: true, supplierProduct: { select: { supplierId: true, productId: true } },
      customerOrderLine: { select: { orderId: true, productId: true, quantity: true } } } } } });
  if (!po || !po.customerOrderId || !po.lines.length || !holds.length ||
      holds.some(hold => hold.status !== "RESERVED" || hold.expiresAt <= now)) {
    throw new SupplierCapacityRejectedError("Purchase order has no unexpired reserved capacity");
  }
  // Enforce the payment boundary here as well as at the supplier entrypoint:
  // an internal caller must not commit capacity by bypassing acknowledgement.
  await tx.$queryRaw`SELECT id FROM "CustomerOrder" WHERE id = ${po.customerOrderId} FOR SHARE`;
  await requireVerifiedPayment(tx, po.customerOrderId);
  const expected = new Map<string, Prisma.Decimal>();
  for (const line of po.lines) {
    if (!line.supplierProductId || !line.supplierProduct || line.supplierProduct.supplierId !== po.supplierId ||
        line.supplierProduct.productId !== line.productId || !line.customerOrderLine ||
        line.customerOrderLine.orderId !== po.customerOrderId || line.customerOrderLine.productId !== line.productId ||
        !line.customerOrderLine.quantity.equals(line.quantity) || !line.quantity.greaterThan(0) || !line.receivedQuantity.equals(0)) {
      throw new SupplierCapacityRejectedError("Purchase order lines do not reconcile");
    }
    expected.set(line.supplierProductId, (expected.get(line.supplierProductId) ?? ZERO).add(line.quantity));
  }
  if (holds.length !== expected.size || holds.some(hold => !expected.get(hold.supplierProductId)?.equals(hold.quantity))) {
    throw new SupplierCapacityRejectedError("Purchase order holds do not match its lines");
  }
  await lockOffers(tx, holds.map(hold => hold.supplierProductId));
  for (const hold of holds) await assertOfferCapacityLedger(tx, hold.supplierProductId);
  const committedAt = await databaseClock(tx);
  if (holds.some(hold => hold.expiresAt <= committedAt)) throw new SupplierCapacityRejectedError("Capacity hold expired during acknowledgement");
  await tx.supplierCapacityReservation.updateMany({ where: { purchaseOrderId, status: "RESERVED" },
    data: { status: "COMMITTED", committedAt } });
}
