import { PrismaClient } from "@/generated/prisma/client";
import { assertSupplierAuthorizationFresh, lockSupplierAuthorization, type SupplierAuthorization } from "./supplier-authorization-transaction";
import { commitPurchaseOrderCapacity } from "./supplier-capacity";
import { requireVerifiedPayment } from "./payment-evidence";

export class SupplierOrderAcknowledgementRejectedError extends Error {
  constructor(message = "Supplier order acknowledgement is not authorized or eligible") {
    super(message); this.name = "SupplierOrderAcknowledgementRejectedError";
  }
}

/** Commits the existing capacity hold, never restores it, when the supplier acknowledges. */
export async function acknowledgeOwnPurchaseOrder(
  db: PrismaClient,
  input: { purchaseOrderId: string; supplierId: string; authorization: SupplierAuthorization; acknowledgementReference: string },
): Promise<{ purchaseOrderId: string; status: "ACKNOWLEDGED" }> {
  if (!input?.purchaseOrderId?.trim() || !input.supplierId?.trim() ||
      !input.acknowledgementReference?.trim() || input.acknowledgementReference.length > 160) {
    throw new SupplierOrderAcknowledgementRejectedError("Valid purchase order and acknowledgement reference required");
  }
  return db.$transaction(async tx => {
    const actor = await lockSupplierAuthorization(tx, input.authorization, input.supplierId, "ORDER_ACKNOWLEDGE");
    const [po] = await tx.$queryRaw<Array<{ id: string; supplierId: string; customerOrderId: string | null; status: string }>>`
      SELECT id, "supplierId", "customerOrderId", status::text AS status FROM "PurchaseOrder"
      WHERE id = ${input.purchaseOrderId} FOR UPDATE`;
    if (!po || po.supplierId !== input.supplierId || po.status !== "SENT" || !po.customerOrderId) {
      throw new SupplierOrderAcknowledgementRejectedError("Only this supplier's linked SENT purchase orders may be acknowledged");
    }
    await tx.$queryRaw`SELECT id FROM "CustomerOrder" WHERE id = ${po.customerOrderId} FOR SHARE`;
    await requireVerifiedPayment(tx, po.customerOrderId);
    const now = await assertSupplierAuthorizationFresh(tx, actor);
    await commitPurchaseOrderCapacity(tx, po.id, now);
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "ACKNOWLEDGED",
      acknowledgedAt: now, acknowledgedByPrincipalId: actor.principal.id } });
    await tx.supplierAuditEvent.create({ data: { supplierId: input.supplierId, principalId: actor.principal.id,
      action: "SUPPLIER_PURCHASE_ORDER_ACKNOWLEDGED", entityType: "PurchaseOrder", entityId: po.id,
      metadata: { acknowledgementReference: input.acknowledgementReference.trim(), membershipId: actor.membership.id,
        membershipVersion: actor.membership.version }, createdAt: now } });
    await assertSupplierAuthorizationFresh(tx, actor);
    return { purchaseOrderId: po.id, status: "ACKNOWLEDGED" as const };
  });
}
