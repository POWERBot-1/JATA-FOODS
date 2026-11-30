import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hasSupplierCapability } from "./supplier-memberships";

export class SupplierOrderAcknowledgementRejectedError extends Error {
  constructor(message = "Supplier order acknowledgement is not authorized or eligible") {
    super(message);
    this.name = "SupplierOrderAcknowledgementRejectedError";
  }
}

/** Acknowledges only a sent purchase order addressed to the supplier represented by the member. */
export async function acknowledgeOwnPurchaseOrder(
  db: PrismaClient,
  input: { purchaseOrderId: string; supplierId: string; principalId: string; acknowledgementReference: string; now?: Date },
): Promise<{ purchaseOrderId: string; status: "ACKNOWLEDGED" }> {
  const now = input.now ?? new Date();
  if (!input.purchaseOrderId.trim() || !input.supplierId.trim() || !input.principalId.trim() ||
      !input.acknowledgementReference.trim() || input.acknowledgementReference.length > 160) {
    throw new SupplierOrderAcknowledgementRejectedError("Valid purchase order and acknowledgement reference required");
  }
  return db.$transaction(async tx => {
    const membership = await tx.supplierMembership.findFirst({
      where: { supplierId: input.supplierId, principalId: input.principalId, status: "ACTIVE",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        supplier: { status: "APPROVED" }, principal: { kind: "SUPPLIER", status: "ACTIVE" } },
      select: { capabilities: true },
    });
    if (!membership || !hasSupplierCapability({ capabilities: membership.capabilities }, "ORDER_ACKNOWLEDGE")) {
      throw new SupplierOrderAcknowledgementRejectedError();
    }
    const po = await tx.purchaseOrder.findUnique({ where: { id: input.purchaseOrderId },
      select: { id: true, supplierId: true, status: true } });
    if (!po || po.supplierId !== input.supplierId || po.status !== "SENT") {
      throw new SupplierOrderAcknowledgementRejectedError("Only this supplier's SENT purchase orders may be acknowledged");
    }
    const changed = await tx.purchaseOrder.updateMany({
      where: { id: po.id, supplierId: input.supplierId, status: "SENT" },
      data: { status: "ACKNOWLEDGED", acknowledgedAt: now, acknowledgedByPrincipalId: input.principalId },
    });
    if (changed.count !== 1) throw new SupplierOrderAcknowledgementRejectedError("Purchase order changed during acknowledgement");
    await tx.supplierAuditEvent.create({ data: { supplierId: input.supplierId, principalId: input.principalId,
      action: "SUPPLIER_PURCHASE_ORDER_ACKNOWLEDGED", entityType: "PurchaseOrder", entityId: po.id,
      metadata: { acknowledgementReference: input.acknowledgementReference.trim() }, createdAt: now } });
    return { purchaseOrderId: po.id, status: "ACKNOWLEDGED" as const };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
