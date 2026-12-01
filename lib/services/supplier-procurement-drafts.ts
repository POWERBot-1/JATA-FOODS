import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";
import { assertOfferCapacityLedger, lockOffers, SupplierCapacityRejectedError } from "./supplier-capacity";
import { requireVerifiedPayment } from "./payment-evidence";

export class ProcurementDraftRejectedError extends Error {
  constructor(message = "Procurement draft is not authorized or eligible") {
    super(message);
    this.name = "ProcurementDraftRejectedError";
  }
}

export interface SupplierLineAssignment {
  orderLineId: string;
  supplierId: string;
}

/**
 * Draft creation is deliberately blocked until trusted payment evidence can
 * be verified. The capacity mechanics below are exercised with an explicitly
 * mocked payment boundary in synthetic tests; they do not initiate procurement.
 */
export async function createSupplierProcurementDrafts(
  db: PrismaClient,
  input: {
    customerOrderId: string;
    planKey: string;
    assignments: SupplierLineAssignment[];
    authorization: StaffAuthorization;
  },
): Promise<{ purchaseOrders: Array<{ id: string; supplierId: string; lineCount: number; totalKes: string }>; reused: boolean }> {
  if (!input.customerOrderId.trim() || !/^[A-Za-z0-9_-]{8,80}$/.test(input.planKey) ||
      !Array.isArray(input.assignments) || input.assignments.length < 1 || input.assignments.length > 100 ||
      input.assignments.some(a => !a.orderLineId?.trim() || !a.supplierId?.trim()) ||
      new Set(input.assignments.map(a => a.orderLineId)).size !== input.assignments.length) {
    throw new ProcurementDraftRejectedError("Valid plan, unique supplier assignments and recent MFA are required");
  }

  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "PROCUREMENT_DRAFT");
    const now = actor.checkedAt;
    // Same-key plans serialize even when the requested suppliers do not overlap.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.planKey}, 0))::text`;
    await tx.$queryRaw`SELECT id FROM "CustomerOrder" WHERE id = ${input.customerOrderId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "OrderLine" WHERE "orderId" = ${input.customerOrderId} ORDER BY id FOR UPDATE`;

    const order = await tx.customerOrder.findUnique({
      where: { id: input.customerOrderId },
      select: { id: true, orderNumber: true, status: true, currency: true,
        lines: { select: { id: true, productId: true, quantity: true, fulfilmentMode: true,
          product: { select: { status: true, requiresColdChain: true } } } } },
    });
    if (!order || order.status !== "PAID" || order.currency !== "KES" || order.lines.length === 0) {
      throw new ProcurementDraftRejectedError("Only a paid KES customer order with lines may be sourced");
    }
    // Stored order/payment state is not provider evidence. The current
    // boundary unconditionally fails closed, including on replay.
    await requireVerifiedPayment(tx, order.id);

    const supplierLines = order.lines.filter(line => line.fulfilmentMode !== "JATA_STOCK");
    if (supplierLines.length !== input.assignments.length ||
        supplierLines.some(line => !input.assignments.some(a => a.orderLineId === line.id))) {
      throw new ProcurementDraftRejectedError("Every supplier-fulfilled line must have exactly one supplier assignment");
    }

    const assignments = input.assignments.map(a => {
      const line = supplierLines.find(l => l.id === a.orderLineId);
      if (!line || line.product.status !== "ACTIVE") throw new ProcurementDraftRejectedError("Assignment references an invalid or inactive order line");
      return { ...a, line };
    });
    const supplierIds = [...new Set(assignments.map(a => a.supplierId))];
    for (const supplierId of [...supplierIds].sort()) {
      await tx.$queryRaw`SELECT id FROM "Supplier" WHERE id = ${supplierId} FOR SHARE`;
    }
    for (const productId of [...new Set(assignments.map(a => a.line.productId))].sort()) {
      await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${productId} FOR SHARE`;
    }
    const offerQuery = {
      where: { supplierId: { in: supplierIds }, productId: { in: assignments.map(a => a.line.productId) },
        available: true, supplier: { status: "APPROVED", foodSafetyVerified: true,
          foodSafetyValidUntil: { gt: now } },
        priceValidUntil: { gt: now },
      },
      select: { id: true, supplierId: true, productId: true, unitCost: true, currency: true,
        minimumOrderQty: true, availableQuantity: true, capacityQuantity: true, coldChainCapable: true,
        lastAvailabilityConfirmedAt: true, priceValidUntil: true, allocatedQuantity: true,
        supplier: { select: { foodSafetyValidUntil: true } } },
    } satisfies Prisma.SupplierProductFindManyArgs;
    const initialOffers = await tx.supplierProduct.findMany(offerQuery);
    await lockOffers(tx, initialOffers.map(offer => offer.id));
    const offers = await tx.supplierProduct.findMany(offerQuery);
    for (const offer of offers) await assertOfferCapacityLedger(tx, offer.id);
    const assertOffersFresh = (checkedAt: Date) => {
      for (const offer of offers) {
        if (!offer.priceValidUntil || offer.priceValidUntil <= checkedAt || !offer.supplier.foodSafetyValidUntil ||
            offer.supplier.foodSafetyValidUntil <= checkedAt || !offer.lastAvailabilityConfirmedAt ||
            offer.lastAvailabilityConfirmedAt > checkedAt || offer.lastAvailabilityConfirmedAt.getTime() < checkedAt.getTime() - 24 * 60 * 60_000) {
          throw new ProcurementDraftRejectedError("Supplier evidence expired during allocation");
        }
      }
    };
    const grouped = new Map<string, typeof assignments>();
    // Encode tuples rather than concatenating IDs with a potentially ambiguous delimiter.
    const pairKey = (supplierId: string, productId: string) => JSON.stringify([supplierId, productId]);
    const offerByPair = new Map(offers.map(o => [pairKey(o.supplierId, o.productId), o]));
    const quantityByPair = new Map<string, Prisma.Decimal>();
    for (const assignment of assignments) {
      const key = pairKey(assignment.supplierId, assignment.line.productId);
      const offer = offerByPair.get(key);
      const qty = assignment.line.quantity;
      if (!offer || offer.currency !== "KES" || !offer.lastAvailabilityConfirmedAt ||
          offer.lastAvailabilityConfirmedAt > now ||
          offer.lastAvailabilityConfirmedAt.getTime() < now.getTime() - 24 * 60 * 60_000 ||
          !offer.unitCost.greaterThan(0) || !offer.minimumOrderQty.greaterThan(0) ||
          !qty.greaterThan(0) || qty.lessThan(offer.minimumOrderQty) ||
          (assignment.line.product.requiresColdChain && !offer.coldChainCapable)) {
        throw new ProcurementDraftRejectedError("Supplier offer, quantity, freshness or cold-chain eligibility failed");
      }
      const total = (quantityByPair.get(key) ?? new Prisma.Decimal(0)).add(qty);
      if (total.greaterThan(offer.availableQuantity) ||
          (offer.capacityQuantity && total.greaterThan(offer.capacityQuantity))) {
        throw new ProcurementDraftRejectedError("Combined quantity exceeds the supplier offer or capacity");
      }
      quantityByPair.set(key, total);
      const rows = grouped.get(assignment.supplierId) ?? [];
      rows.push(assignment);
      grouped.set(assignment.supplierId, rows);
    }

    const prefix = `${input.planKey}:`;
    // A plan can contain several supplier POs. Search all of them, not just the
    // requested supplier keys, before deciding whether a request is a replay.
    const candidates = await tx.purchaseOrder.findMany({
      where: { procurementPlanKey: { startsWith: prefix } },
      select: { id: true, supplierId: true, customerOrderId: true, procurementPlanKey: true,
        status: true, currency: true, total: true,
        lines: { select: { id: true, customerOrderLineId: true, productId: true,
          supplierProductId: true, quantity: true, unitCost: true, lineTotal: true } } },
    });
    // PostgreSQL LIKE treats underscores as wildcards. Filter its candidates
    // with an exact string prefix so a different key cannot become this plan.
    const existing = candidates.filter(po => po.procurementPlanKey?.startsWith(prefix));
    if (existing.length > 0) {
      const conflict = existing.length !== supplierIds.length || existing.some(po => {
        const rows = grouped.get(po.supplierId);
        if (!rows || po.customerOrderId !== order.id || po.status !== "DRAFT" || po.currency !== "KES" ||
            po.procurementPlanKey !== `${prefix}${po.supplierId}` || po.lines.length !== rows.length) return true;
        const stored = new Map(po.lines.map(line => [line.customerOrderLineId, line]));
        let total = new Prisma.Decimal(0);
        for (const row of rows) {
          const line = stored.get(row.line.id);
          const offer = offerByPair.get(pairKey(po.supplierId, row.line.productId))!;
          const lineTotal = offer.unitCost.mul(row.line.quantity).toDecimalPlaces(2);
          if (!line || line.productId !== row.line.productId || line.supplierProductId !== offer.id ||
              !line.quantity.equals(row.line.quantity) || !line.unitCost.equals(offer.unitCost) ||
              !line.lineTotal.equals(lineTotal)) return true;
          total = total.add(lineTotal);
        }
        return !po.total.equals(total.toDecimalPlaces(2));
      });
      if (conflict) throw new ProcurementDraftRejectedError("Procurement plan key conflicts with an existing plan");
      const holds = await tx.supplierCapacityReservation.findMany({ where: { purchaseOrderId: { in: existing.map(po => po.id) } },
        select: { purchaseOrderId: true, supplierProductId: true, quantity: true, status: true, expiresAt: true } });
      for (const po of existing) {
        const expected = new Map<string, Prisma.Decimal>();
        for (const line of po.lines) {
          if (!line.supplierProductId) throw new SupplierCapacityRejectedError("Draft line lacks an offer");
          expected.set(line.supplierProductId, (expected.get(line.supplierProductId) ?? new Prisma.Decimal(0)).add(line.quantity));
        }
        const poHolds = holds.filter(hold => hold.purchaseOrderId === po.id);
        if (poHolds.length !== expected.size || poHolds.some(hold => hold.status !== "RESERVED" || hold.expiresAt <= now ||
            !expected.get(hold.supplierProductId)?.equals(hold.quantity))) throw new SupplierCapacityRejectedError("Draft capacity replay is inconsistent or expired");
      }
      const finalNow = await assertStaffAuthorizationFresh(tx, actor);
      assertOffersFresh(finalNow);
      if (holds.some(hold => hold.expiresAt <= finalNow)) throw new SupplierCapacityRejectedError("Draft capacity replay expired");
      return { purchaseOrders: existing.map(po => ({ id: po.id, supplierId: po.supplierId,
        lineCount: po.lines.length, totalKes: po.total.toString() })), reused: true };
    }

    for (const [pair, quantity] of quantityByPair) {
      const offer = offerByPair.get(pair)!;
      if (offer.allocatedQuantity.add(quantity).greaterThan(offer.availableQuantity) ||
          (offer.capacityQuantity && offer.allocatedQuantity.add(quantity).greaterThan(offer.capacityQuantity))) {
        throw new ProcurementDraftRejectedError("Combined quantity exceeds remaining supplier capacity");
      }
    }
    const holdExpiresAt = new Date(now.getTime() + 30 * 60_000);
    const purchaseOrders = [];
    for (const [supplierId, rows] of grouped) {
      const poLines = rows.map(row => {
        const offer = offerByPair.get(pairKey(supplierId, row.line.productId))!;
        const lineTotal = offer.unitCost.mul(row.line.quantity).toDecimalPlaces(2);
        return { productId: row.line.productId, customerOrderLineId: row.line.id,
          supplierProductId: offer.id, quantity: row.line.quantity, unitCost: offer.unitCost, lineTotal };
      });
      const total = poLines.reduce((sum, line) => sum.add(line.lineTotal), new Prisma.Decimal(0)).toDecimalPlaces(2);
      const key = `${prefix}${supplierId}`;
      // Do not truncate either input: different plans or suppliers often share prefixes.
      const poNumber = `JFO-${createHash("sha256").update(input.planKey).update("\0").update(supplierId).digest("hex")}`;
      const po = await tx.purchaseOrder.create({
        data: { poNumber,
          procurementPlanKey: key, supplierId, customerOrderId: order.id,
          status: "DRAFT", currency: "KES", total,
          lines: { create: poLines } },
        select: { id: true, supplierId: true, total: true, lines: { select: { id: true } } },
      });
      const byOffer = new Map<string, Prisma.Decimal>();
      for (const line of poLines) byOffer.set(line.supplierProductId,
        (byOffer.get(line.supplierProductId) ?? new Prisma.Decimal(0)).add(line.quantity));
      for (const [offerId, quantity] of [...byOffer].sort(([a], [b]) => a.localeCompare(b))) {
        const changed = await tx.$executeRaw`UPDATE "SupplierProduct" SET "allocatedQuantity" = "allocatedQuantity" + ${quantity}
          WHERE id = ${offerId} AND available = true AND "allocatedQuantity" >= 0
          AND "allocatedQuantity" + ${quantity} <= "availableQuantity"
          AND ("capacityQuantity" IS NULL OR "allocatedQuantity" + ${quantity} <= "capacityQuantity")`;
        if (changed !== 1) throw new SupplierCapacityRejectedError("Supplier capacity changed during allocation");
        await tx.supplierCapacityReservation.create({ data: { purchaseOrderId: po.id, supplierProductId: offerId,
          quantity, expiresAt: holdExpiresAt, status: "RESERVED" } });
      }
      await tx.auditEvent.create({ data: { actorId: actor.staffUserId, action: "SUPPLIER_PROCUREMENT_DRAFT_CREATED",
        entityType: "PurchaseOrder", entityId: po.id,
        metadata: { customerOrderId: order.id, customerOrderNumber: order.orderNumber,
          supplierId, lineCount: po.lines.length, totalKes: total.toString(),
          procurementPlanKey: key, status: "DRAFT" }, createdAt: now } });
      purchaseOrders.push({ id: po.id, supplierId, lineCount: po.lines.length, totalKes: total.toString() });
    }
    const finalNow = await assertStaffAuthorizationFresh(tx, actor);
    assertOffersFresh(finalNow);
    if (holdExpiresAt <= finalNow) throw new SupplierCapacityRejectedError("Draft capacity expired during allocation");
    return { purchaseOrders, reused: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
