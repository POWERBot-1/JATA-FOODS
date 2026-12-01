import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { inspectOfferCapacity } from "./supplier-capacity";
import { isSupplierReceiptCustodyAllowed } from "./supplier-custody";
import { hasRecordedDecreaseMismatch } from "./recorded-stock-decreases";

export type CommerceIntegrityIssue = { code: string; entityId: string };

/**
 * Read-only, deterministic diagnostics, not a repair routine. It identifies
 * contradictions and missing evidence; stored PAID is deliberately not treated
 * as verified provider evidence. It does not authorize fulfilment or spending.
 */
export async function inspectCommerceOrder(tx: Prisma.TransactionClient, orderId: string, now: Date) {
  const issues: CommerceIntegrityIssue[] = [];
  const add = (code: string, entityId: string) => issues.push({ code, entityId });
  const order = await tx.customerOrder.findUnique({ where: { id: orderId }, select: {
    id: true, buyerId: true, status: true, currency: true, subtotal: true, deliveryFee: true, discountTotal: true, total: true,
    buyer: { select: { status: true } }, deliverySite: { select: { buyerId: true, isActive: true } },
    deliveries: { select: { id: true, status: true } },
    lines: { select: { id: true, productId: true, quantity: true, unitPrice: true, lineTotal: true, fulfilmentMode: true,
      stockReservations: { select: { id: true, lotId: true, locationId: true, tenantId: true, buyerId: true, principalId: true,
        quantity: true, status: true, expiresAt: true } } } },
    purchaseOrders: { select: { id: true, supplierId: true, customerOrderId: true, status: true, procurementPlanKey: true,
      currency: true, total: true, capacityReservations: { select: { id: true, supplierProductId: true, status: true, quantity: true } },
      lines: { select: { id: true, customerOrderLineId: true, productId: true, supplierProductId: true, quantity: true,
        receivedQuantity: true, unitCost: true, lineTotal: true,
        supplierProduct: { select: { supplierId: true, productId: true } },
        receipts: { select: { id: true, supplierId: true, productId: true, quantityMilli: true, status: true,
          location: { select: { isActive: true, locationType: true, custodianSupplierId: true } } } } } } } },
  } });
  if (!order) return { orderId, status: "BLOCKED" as const, issues: [{ code: "ORDER_MISSING", entityId: orderId }] };
  const tenant = await tx.commerceTenant.findUnique({ where: { buyerId: order.buyerId }, select: { id: true, status: true } });
  if (!tenant || tenant.status !== "ACTIVE") add("TENANT_NOT_ACTIVE", order.id);
  if (order.buyer.status !== "ACTIVE") add("BUYER_NOT_ACTIVE", order.id);
  if (!order.deliverySite.isActive || order.deliverySite.buyerId !== order.buyerId) add("DELIVERY_SITE_MISMATCH", order.id);
  if (order.currency !== "KES") add("ORDER_CURRENCY", order.id);
  if (!order.lines.length) add("ORDER_LINES_MISSING", order.id);
  const subtotal = order.lines.reduce((sum, line) => sum.add(line.lineTotal), new Prisma.Decimal(0));
  if (!subtotal.equals(order.subtotal) || !order.subtotal.add(order.deliveryFee).sub(order.discountTotal).equals(order.total)) add("ORDER_TOTAL_MISMATCH", order.id);
  if (["PAID", "SOURCING", "PROCESSING", "READY_FOR_DISPATCH", "DISPATCHED", "DELIVERED"].includes(order.status)) {
    add("PAYMENT_EVIDENCE_UNVERIFIED", order.id);
  }
  const lotIds = new Set<string>();
  const principalIds = new Set<string>();
  for (const line of order.lines) {
    if (!line.quantity.greaterThan(0) || line.unitPrice.lessThan(0) ||
        !line.quantity.mul(line.unitPrice).toDecimalPlaces(2).equals(line.lineTotal)) add("ORDER_LINE_VALUE_MISMATCH", line.id);
    let activeOrConsumed = new Prisma.Decimal(0);
    for (const reservation of line.stockReservations) {
      lotIds.add(reservation.lotId);
      if (reservation.principalId) principalIds.add(reservation.principalId);
      if (!tenant || reservation.tenantId !== tenant.id || reservation.buyerId !== order.buyerId || !reservation.principalId ||
          !reservation.quantity.greaterThan(0) || line.fulfilmentMode !== "JATA_STOCK") add("RESERVATION_SCOPE_MISMATCH", reservation.id);
      if (reservation.status === "ACTIVE" || reservation.status === "CONSUMED") activeOrConsumed = activeOrConsumed.add(reservation.quantity);
      if (reservation.status === "ACTIVE" && reservation.expiresAt <= now) add("RESERVATION_EXPIRED", reservation.id);
    }
    if (activeOrConsumed.greaterThan(line.quantity)) add("LINE_OVERALLOCATED", line.id);
  }
  const memberships = tenant ? await tx.buyerMembership.findMany({ where: { tenantId: tenant.id, buyerId: order.buyerId,
    principalId: { in: [...principalIds] } }, select: { principalId: true } }) : [];
  for (const principalId of principalIds) if (!memberships.some(member => member.principalId === principalId)) add("RESERVATION_MEMBERSHIP_MISSING", principalId);
  const lots = await tx.stockLot.findMany({ where: { id: { in: [...lotIds] } }, select: {
    id: true, productId: true, locationId: true, stockOwnerType: true, ownerSupplierId: true, status: true,
    quantityReceived: true, quantityAvailable: true, quantityReserved: true, expiryAt: true,
    qualityReleasedAt: true, qualityReleasedByStaffUserId: true, qualityReleaseReference: true, temperatureC: true,
    location: { select: { isActive: true, custodianSupplierId: true } }, product: { select: { status: true, requiresColdChain: true } },
    reservations: { select: { id: true, quantity: true, status: true, orderLineId: true, locationId: true } },
  } });
  for (const lot of lots) {
    const active = lot.reservations.filter(r => r.status === "ACTIVE").reduce((sum, r) => sum.add(r.quantity), new Prisma.Decimal(0));
    if (!active.equals(lot.quantityReserved) || lot.quantityAvailable.lessThan(0) || lot.quantityReserved.lessThan(0) ||
        lot.quantityAvailable.add(lot.quantityReserved).greaterThan(lot.quantityReceived)) add("LOT_BALANCE_MISMATCH", lot.id);
    if (await hasRecordedDecreaseMismatch(tx, lot)) add("LOT_RECORDED_DECREASE_MISMATCH", lot.id);
    for (const line of order.lines) for (const r of line.stockReservations.filter(r => r.lotId === lot.id)) {
      if (lot.productId !== line.productId || r.locationId !== lot.locationId) add("RESERVATION_LOT_MISMATCH", r.id);
      if (r.status === "ACTIVE" && (lot.stockOwnerType !== "JATA" || lot.ownerSupplierId !== null ||
          lot.location.custodianSupplierId !== null || !lot.location.isActive || lot.product.status !== "ACTIVE" ||
          !lot.qualityReleasedAt || lot.qualityReleasedAt > now || !lot.qualityReleasedByStaffUserId?.trim() || !lot.qualityReleaseReference?.trim() ||
          (lot.product.requiresColdChain && lot.temperatureC === null) || (lot.expiryAt && lot.expiryAt <= now) ||
          !["AVAILABLE", "RESERVED"].includes(lot.status))) add("ACTIVE_LOT_INELIGIBLE", r.id);
    }
  }
  const offerIds = new Set<string>();
  for (const po of order.purchaseOrders) {
    if (po.customerOrderId !== order.id || !po.procurementPlanKey || po.currency !== "KES" || !po.lines.length) add("PURCHASE_ORDER_SCOPE_MISMATCH", po.id);
    let total = new Prisma.Decimal(0);
    for (const line of po.lines) {
      const source = order.lines.find(row => row.id === line.customerOrderLineId);
      if (line.supplierProductId) offerIds.add(line.supplierProductId);
      if (!source || source.fulfilmentMode === "JATA_STOCK" || source.productId !== line.productId ||
          !source.quantity.equals(line.quantity) || !line.supplierProduct || line.supplierProduct.supplierId !== po.supplierId ||
          line.supplierProduct.productId !== line.productId || !line.quantity.greaterThan(0)) add("PURCHASE_LINE_MISMATCH", line.id);
      if (!line.quantity.mul(line.unitCost).toDecimalPlaces(2).equals(line.lineTotal)) add("PURCHASE_LINE_VALUE_MISMATCH", line.id);
      total = total.add(line.lineTotal);
      let accepted = 0n;
      for (const receipt of line.receipts) {
        if (receipt.supplierId !== po.supplierId || receipt.productId !== line.productId || receipt.quantityMilli <= 0n ||
            !receipt.location.isActive || !isSupplierReceiptCustodyAllowed(receipt.location, po.supplierId)) {
          add("RECEIPT_SCOPE_MISMATCH", receipt.id);
        }
        if (receipt.status === "ACCEPTED") accepted += receipt.quantityMilli;
      }
      if (!new Prisma.Decimal(accepted.toString()).div(1000).equals(line.receivedQuantity) ||
          line.receivedQuantity.lessThan(0) || line.receivedQuantity.greaterThan(line.quantity)) add("RECEIPT_QUANTITY_MISMATCH", line.id);
    }
    if (!total.equals(po.total)) add("PURCHASE_ORDER_TOTAL_MISMATCH", po.id);
  }
  for (const id of [...offerIds].sort()) {
    const capacity = await inspectOfferCapacity(tx, id);
    for (const problem of capacity.issues) add(`SUPPLIER_CAPACITY_${problem.split(":")[0]}`, id);
  }
  if (["DISPATCHED", "DELIVERED"].includes(order.status)) {
    if (!order.deliveries.length) add("FULFILMENT_DELIVERY_MISSING", order.id);
    for (const line of order.lines) {
      if (line.fulfilmentMode === "JATA_STOCK") {
        const consumed = line.stockReservations.filter(r => r.status === "CONSUMED").reduce((sum, r) => sum.add(r.quantity), new Prisma.Decimal(0));
        if (!consumed.equals(line.quantity)) add("FULFILMENT_STOCK_NOT_CONSUMED", line.id);
      } else if (!order.purchaseOrders.some(po => ["ACKNOWLEDGED", "PARTIALLY_RECEIVED", "RECEIVED"].includes(po.status) &&
        po.lines.some(row => row.customerOrderLineId === line.id))) add("FULFILMENT_SUPPLIER_NOT_COMMITTED", line.id);
    }
  }
  const unique = new Map(issues.map(issue => [`${issue.code}\0${issue.entityId}`, issue]));
  const sorted = [...unique.values()].sort((a, b) => a.code.localeCompare(b.code) || a.entityId.localeCompare(b.entityId));
  return { orderId, status: sorted.length ? "BLOCKED" as const : "OK" as const, issues: sorted };
}

export async function reconcileCommerceOrder(db: PrismaClient, input: { authorization: StaffAuthorization; orderId: string }) {
  if (!input?.orderId?.trim()) throw new Error("Order ID is required");
  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "CAPACITY_MANAGE");
    const result = await inspectCommerceOrder(tx, input.orderId, actor.checkedAt);
    await assertStaffAuthorizationFresh(tx, actor);
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
