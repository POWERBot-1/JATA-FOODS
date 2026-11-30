import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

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
 * Builds supplier-attributed DRAFT purchase orders for an order whose stored
 * status is PAID. This does not verify payment evidence, authenticate a staff
 * bearer session, approve or send an order, reserve supplier stock, or authorize
 * spend. Do not expose it without those independently reviewed boundaries.
 */
export async function createSupplierProcurementDrafts(
  db: PrismaClient,
  input: {
    customerOrderId: string;
    planKey: string;
    assignments: SupplierLineAssignment[];
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{ purchaseOrders: Array<{ id: string; supplierId: string; lineCount: number; totalKes: string }>; reused: boolean }> {
  const now = input.now ?? new Date();
  if (!input.customerOrderId.trim() || !/^[A-Za-z0-9_-]{8,80}$/.test(input.planKey) ||
      !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Array.isArray(input.assignments) || input.assignments.length < 1 || input.assignments.length > 100 ||
      input.assignments.some(a => !a.orderLineId?.trim() || !a.supplierId?.trim()) ||
      new Set(input.assignments.map(a => a.orderLineId)).size !== input.assignments.length ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new ProcurementDraftRejectedError("Valid plan, unique supplier assignments and recent MFA are required");
  }

  return db.$transaction(async tx => {
    const session = await tx.staffSession.findUnique({ where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true } });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new ProcurementDraftRejectedError("Active MFA-verified staff session required");
    }
    const actor = await tx.staffUser.findUnique({ where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true,
        mfaCredential: { select: { verifiedAt: true, enabledAt: true } } } });
    if (!actor || actor.status !== "ACTIVE" || !["OWNER", "PROCUREMENT"].includes(actor.role) ||
        !actor.mfaEnforced || !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
        input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt) {
      throw new ProcurementDraftRejectedError("OWNER or PROCUREMENT with enrolled MFA is required");
    }

    const order = await tx.customerOrder.findUnique({
      where: { id: input.customerOrderId },
      select: { id: true, orderNumber: true, status: true, currency: true,
        lines: { select: { id: true, productId: true, quantity: true, fulfilmentMode: true,
          product: { select: { status: true, requiresColdChain: true } } } } },
    });
    if (!order || order.status !== "PAID" || order.currency !== "KES" || order.lines.length === 0) {
      throw new ProcurementDraftRejectedError("Only a paid KES customer order with lines may be sourced");
    }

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
    const offers = await tx.supplierProduct.findMany({
      where: { supplierId: { in: supplierIds }, productId: { in: assignments.map(a => a.line.productId) },
        available: true, supplier: { status: "APPROVED", foodSafetyVerified: true,
          foodSafetyValidUntil: { gt: now } },
        AND: [{ OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }] }],
      },
      select: { id: true, supplierId: true, productId: true, unitCost: true, currency: true,
        minimumOrderQty: true, availableQuantity: true, capacityQuantity: true, coldChainCapable: true,
        lastAvailabilityConfirmedAt: true, priceValidUntil: true },
    });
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
      return { purchaseOrders: existing.map(po => ({ id: po.id, supplierId: po.supplierId,
        lineCount: po.lines.length, totalKes: po.total.toString() })), reused: true };
    }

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
      await tx.auditEvent.create({ data: { actorId: actor.id, action: "SUPPLIER_PROCUREMENT_DRAFT_CREATED",
        entityType: "PurchaseOrder", entityId: po.id,
        metadata: { customerOrderId: order.id, customerOrderNumber: order.orderNumber,
          supplierId, lineCount: po.lines.length, totalKes: total.toString(),
          procurementPlanKey: key, status: "DRAFT" }, createdAt: now } });
      purchaseOrders.push({ id: po.id, supplierId, lineCount: po.lines.length, totalKes: total.toString() });
    }
    return { purchaseOrders, reused: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
