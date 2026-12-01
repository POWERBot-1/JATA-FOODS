import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { hashCommerceSessionToken } from "./commerce-session-crypto";
import { hashSessionToken } from "./staff-sessions";
import { createSupplierProcurementDrafts } from "./supplier-procurement-drafts";
import { closeDraftCapacity, commitPurchaseOrderCapacity } from "./supplier-capacity";
import { acknowledgeOwnPurchaseOrder } from "./supplier-order-acknowledgement";
import { submitSupplierStockReceipt } from "./supplier-commerce";
import { reviewSupplierStockReceipt } from "./review-supplier-stock-receipt";
import { releaseQuarantinedStock } from "./stock-quality-release";
import { recordStockDecrease } from "./stock-adjustments";
import { StaffAuthorizationRejectedError } from "./staff-authorization-transaction";
import { SupplierAuthorizationRejectedError } from "./supplier-authorization-transaction";

// Unlike the capacity-mechanics suite, this test does not mock the payment
// boundary. Every row below is synthetic and belongs to the disposable CI DB.
const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const id = (kind: string) => `payment_gate_${kind}_${stamp}`;
const buyerId = id("buyer"), siteId = id("site"), categoryId = id("category"), productId = id("product");
const supplierId = id("supplier"), offerId = id("offer"), locationId = id("location");
const staffId = id("staff"), staffSessionId = id("staff_session"), principalId = id("principal");
const supplierSessionId = id("supplier_session"), membershipId = id("membership");
const orderKinds = ["draft", "replay", "sent", "receipt", "quality", "cancel", "expire"] as const;
const orderIds = orderKinds.map(kind => id(`order_${kind}`));
const poKinds = ["replay", "sent", "receipt", "quality", "cancel", "expire"] as const;
const poIds = poKinds.map(kind => id(`po_${kind}`));
const receiptId = id("pending_receipt"), acceptedId = id("accepted_receipt"), lotId = id("lot");
const staffToken = randomBytes(32).toString("base64url"), supplierToken = randomBytes(32).toString("base64url");
const staffAuthorization = { sessionToken: staffToken, sessionId: staffSessionId, staffUserId: staffId, staffVersion: 0 };
const decreaseKey = `payment_gate_decrease_${stamp}`;
const supplierAuthorization = { sessionToken: supplierToken, sessionId: supplierSessionId, principalId,
  principalVersion: 0, membershipId, membershipVersion: 0 };
let verifiedDisposable = false;
async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expectedDir = process.env.GITHUB_ACTIONS === "true"
    ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expectedDir || identity.port !== 5432) {
    throw new Error("Payment gate integration requires the verified disposable database");
  }
}

describe.skipIf(!enabled)("unmocked payment evidence gate on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await verifyDisposable();
    verifiedDisposable = true;
    const now = new Date(), past = new Date(now.getTime() - 60_000), future = new Date(now.getTime() + 86_400_000);
    await db.staffUser.create({ data: { id: staffId, email: `${staffId}@example.invalid`, displayName: "Synthetic staff",
      role: "OWNER", status: "ACTIVE", commerceCapabilities: ["PROCUREMENT_DRAFT", "CAPACITY_MANAGE", "RECEIPT_REVIEW", "STOCK_QUALITY", "STOCK_ADJUST"],
      mfaCredential: { create: { encryptedSecret: "synthetic", encryptionKeyVersion: "fixture", enabledAt: past, verifiedAt: past } } } });
    await db.staffSession.create({ data: { id: staffSessionId, staffUserId: staffId, tokenHash: hashSessionToken(staffToken),
      mfaVerifiedAt: new Date(now.getTime()-1000), expiresAt: future } });
    await db.buyer.create({ data: { id: buyerId, legalName: "Synthetic buyer", businessType: "TEST", status: "ACTIVE" } });
    await db.deliverySite.create({ data: { id: siteId, buyerId, label: "Synthetic site", county: "TEST", locality: "TEST", addressText: "TEST", isActive: true } });
    await db.productCategory.create({ data: { id: categoryId, name: id("category_name"), slug: id("category_slug") } });
    await db.product.create({ data: { id: productId, categoryId, sku: productId, name: "Synthetic product",
      baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
    await db.supplier.create({ data: { id: supplierId, legalName: "Synthetic supplier", supplierType: "TEST", phoneE164: id("phone"),
      county: "TEST", locality: "TEST", status: "APPROVED", foodSafetyVerified: true, foodSafetyValidUntil: future } });
    await db.inventoryLocation.create({ data: { id: locationId, name: "Synthetic warehouse", locationType: "SUPPLIER_WAREHOUSE",
      county: "TEST", isActive: true, custodianSupplierId: supplierId } });
    await db.supplierProduct.create({ data: { id: offerId, supplierId, productId, unitCost: "10", currency: "KES",
      minimumOrderQty: "1", available: true, availableQuantity: "10", capacityQuantity: "10", allocatedQuantity: "6",
      lastAvailabilityConfirmedAt: now, priceValidUntil: future } });
    await db.commercePrincipal.create({ data: { id: principalId, kind: "SUPPLIER", status: "ACTIVE" } });
    await db.commerceSession.create({ data: { id: supplierSessionId, principalId, tokenHash: hashCommerceSessionToken(supplierToken),
      assurance: "MFA_VERIFIED", authenticatedAt: past, expiresAt: future } });
    await db.supplierMembership.create({ data: { id: membershipId, supplierId, principalId, status: "ACTIVE", role: "ORDER_MANAGER",
      capabilities: ["ORDER_ACKNOWLEDGE", "INVENTORY_WRITE"], approvedAt: past, approvalRef: "synthetic-approval" } });
    for (const kind of orderKinds) {
      await db.customerOrder.create({ data: { id: id(`order_${kind}`), orderNumber: id(`order_${kind}`), buyerId, deliverySiteId: siteId,
        status: "PAID", currency: "KES", subtotal: "10", total: "10", lines: { create: { id: id(`line_${kind}`), productId,
          quantity: "1", unitPrice: "10", lineTotal: "10", fulfilmentMode: "SUPPLIER_DIRECT" } } } });
    }
    for (const kind of ["replay", "sent", "receipt", "quality"] as const) {
      await db.payment.create({ data: { orderId: id(`order_${kind}`), provider: "UNTRUSTED_SYNTHETIC",
        providerReference: id(`forged_reference_${kind}`), idempotencyKey: id(`forged_payment_${kind}`), amount: "10", currency: "KES",
        status: "SUCCEEDED", verifiedAt: now, rawEventRef: "synthetic-forgery" } });
    }
    for (const kind of poKinds) {
      const status = kind === "sent" ? "SENT" : kind === "receipt" ? "ACKNOWLEDGED" : kind === "quality" ? "RECEIVED" : "DRAFT";
      await db.purchaseOrder.create({ data: { id: id(`po_${kind}`), poNumber: id(`po_number_${kind}`),
        procurementPlanKey: kind === "replay" ? `${id("plan_replay")}:${supplierId}` : id(`plan_${kind}`),
        supplierId, customerOrderId: id(`order_${kind}`), status, currency: "KES", total: "10",
        lines: { create: { id: id(`po_line_${kind}`), productId, supplierProductId: offerId,
          customerOrderLineId: id(`line_${kind}`), quantity: "1", receivedQuantity: kind === "quality" ? "1" : "0",
          unitCost: "10", lineTotal: "10" } } } });
      const committed = kind === "receipt" || kind === "quality";
      await db.supplierCapacityReservation.create({ data: { id: id(`hold_${kind}`), purchaseOrderId: id(`po_${kind}`),
        supplierProductId: offerId, quantity: "1", status: committed ? "COMMITTED" : "RESERVED",
        expiresAt: kind === "expire" ? past : future, committedAt: committed ? past : null } });
    }
    await db.supplierStockReceipt.create({ data: { id: receiptId, supplierId, productId, locationId,
      submittedByPrincipalId: principalId, lotCode: id("pending_lot"), quantityMilli: 1000n, expiryAt: future,
      purchaseOrderLineId: id("po_line_receipt"), status: "PENDING_REVIEW" } });
    await db.supplierStockReceipt.create({ data: { id: acceptedId, supplierId, productId, locationId,
      submittedByPrincipalId: principalId, lotCode: id("accepted_lot"), quantityMilli: 1000n, expiryAt: future,
      purchaseOrderLineId: id("po_line_quality"), status: "ACCEPTED", reviewedAt: past,
      reviewedByStaffUserId: staffId, reviewReference: "synthetic-review" } });
    await db.stockLot.create({ data: { id: lotId, productId, locationId, supplierId, ownerSupplierId: supplierId,
      lotCode: id("accepted_lot"), stockOwnerType: "SUPPLIER", quantityReceived: "1", quantityAvailable: "0",
      quantityReserved: "0", status: "QUARANTINE", expiryAt: future } });
    await db.stockMovement.create({ data: { lotId, locationId, type: "RECEIPT", quantity: "1", reference: acceptedId } });
    await db.auditEvent.create({ data: { actorId: staffId, action: "SUPPLIER_STOCK_RECEIPT_ACCEPTED",
      entityType: "SupplierStockReceipt", entityId: acceptedId, metadata: { stockLotId: lotId } } });
  });

  afterAll(async () => {
    // If identity verification failed, even scoped fixture cleanup must not run.
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    try {
      await verifyDisposable();
      await db.idempotencyRecord.deleteMany({ where: { scope: "stock.decrease.v1", key: decreaseKey } });
      // Include generated IDs if an assertion fails after an unexpected write.
      // All lookups are scoped to this run's random fixture IDs.
      const [pos, receipts, lots] = await Promise.all([
        db.purchaseOrder.findMany({ where: { customerOrderId: { in: orderIds } }, select: { id: true } }),
        db.supplierStockReceipt.findMany({ where: { supplierId }, select: { id: true } }),
        db.stockLot.findMany({ where: { locationId }, select: { id: true } }),
      ]);
      const allPoIds = [...new Set([...poIds, ...pos.map(po => po.id)])];
      const allReceiptIds = [...new Set([receiptId, acceptedId, ...receipts.map(receipt => receipt.id)])];
      const allLotIds = [...new Set([lotId, ...lots.map(lot => lot.id)])];
      await db.auditEvent.deleteMany({ where: { OR: [
        { entityType: "PurchaseOrder", entityId: { in: allPoIds } },
        { entityType: "SupplierStockReceipt", entityId: { in: allReceiptIds } },
        { entityType: "StockLot", entityId: { in: allLotIds } },
      ] } });
      await db.supplierAuditEvent.deleteMany({ where: { principalId } });
      await db.stockMovement.deleteMany({ where: { lotId: { in: allLotIds } } });
      await db.stockLot.deleteMany({ where: { id: { in: allLotIds } } });
      await db.supplierStockReceipt.deleteMany({ where: { id: { in: allReceiptIds } } });
      await db.supplierCapacityReservation.deleteMany({ where: { purchaseOrderId: { in: allPoIds } } });
      await db.purchaseOrder.deleteMany({ where: { id: { in: allPoIds } } });
      await db.payment.deleteMany({ where: { orderId: { in: orderIds } } });
      await db.customerOrder.deleteMany({ where: { id: { in: orderIds } } });
      await db.supplierMembership.deleteMany({ where: { id: membershipId } });
      await db.commerceSession.deleteMany({ where: { principalId } });
      await db.commercePrincipal.deleteMany({ where: { id: principalId } });
      await db.supplierProduct.deleteMany({ where: { id: offerId } });
      await db.inventoryLocation.deleteMany({ where: { id: locationId } });
      await db.supplier.deleteMany({ where: { id: supplierId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.productCategory.deleteMany({ where: { id: categoryId } });
      await db.deliverySite.deleteMany({ where: { id: siteId } });
      await db.buyer.deleteMany({ where: { id: buyerId } });
      await db.staffSession.deleteMany({ where: { id: staffSessionId } });
      await db.staffUser.deleteMany({ where: { id: staffId } });
    } finally {
      await db.$disconnect();
    }
  });

  it("still rejects invalid staff and supplier bearers before reaching the payment gate", async () => {
    await expect(createSupplierProcurementDrafts(db, { authorization: { ...staffAuthorization, sessionToken: "X".repeat(43) },
      customerOrderId: id("order_draft"), planKey: id("plan_request"), assignments: [{ orderLineId: id("line_draft"), supplierId }] }))
      .rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
    await expect(acknowledgeOwnPurchaseOrder(db, { purchaseOrderId: id("po_sent"), supplierId,
      authorization: { ...supplierAuthorization, sessionToken: "X".repeat(43) }, acknowledgementReference: "synthetic" }))
      .rejects.toBeInstanceOf(SupplierAuthorizationRejectedError);
  });

  it("refuses a PAID order with missing or forged SUCCEEDED payment rows without creating a draft or hold", async () => {
    const input = { authorization: staffAuthorization, customerOrderId: id("order_draft"), planKey: id("plan_request"),
      assignments: [{ orderLineId: id("line_draft"), supplierId }] };
    const before = await db.supplierProduct.findUniqueOrThrow({ where: { id: offerId } });
    await expect(createSupplierProcurementDrafts(db, input)).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    await db.payment.create({ data: { orderId: input.customerOrderId, provider: "UNTRUSTED_SYNTHETIC", providerReference: id("forged_reference"),
      idempotencyKey: id("forged_payment"), amount: "10", currency: "KES", status: "SUCCEEDED",
      verifiedAt: new Date(), rawEventRef: "synthetic-forgery" } });
    await expect(createSupplierProcurementDrafts(db, input)).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    expect(await db.purchaseOrder.count({ where: { customerOrderId: input.customerOrderId } })).toBe(0);
    expect(await db.supplierCapacityReservation.count({ where: { purchaseOrder: { customerOrderId: input.customerOrderId } } })).toBe(0);
    expect((await db.supplierProduct.findUniqueOrThrow({ where: { id: offerId } })).allocatedQuantity.toString()).toBe(before.allocatedQuantity.toString());
  });

  it("refuses an exact replay of an existing draft even with a forged SUCCEEDED payment", async () => {
    const input = { authorization: staffAuthorization, customerOrderId: id("order_replay"), planKey: id("plan_replay"),
      assignments: [{ orderLineId: id("line_replay"), supplierId }] };
    const before = await db.supplierProduct.findUniqueOrThrow({ where: { id: offerId } });
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: id("po_replay") } })).procurementPlanKey)
      .toBe(`${input.planKey}:${supplierId}`);
    await expect(createSupplierProcurementDrafts(db, input)).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    expect(await db.purchaseOrder.count({ where: { customerOrderId: input.customerOrderId } })).toBe(1);
    expect((await db.supplierCapacityReservation.findUniqueOrThrow({ where: { id: id("hold_replay") } })).status).toBe("RESERVED");
    expect((await db.supplierProduct.findUniqueOrThrow({ where: { id: offerId } })).allocatedQuantity.toString())
      .toBe(before.allocatedQuantity.toString());
    expect(await db.auditEvent.count({ where: { entityType: "PurchaseOrder", entityId: id("po_replay") } })).toBe(0);
  });

  it("refuses supplier acknowledgement without committing the existing capacity hold", async () => {
    await expect(acknowledgeOwnPurchaseOrder(db, { purchaseOrderId: id("po_sent"), supplierId,
      authorization: supplierAuthorization, acknowledgementReference: "synthetic" })).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    await expect(db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${id("po_sent")} FOR UPDATE`;
      await commitPurchaseOrderCapacity(tx, id("po_sent"), new Date());
    })).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: id("po_sent") } })).status).toBe("SENT");
    expect((await db.supplierCapacityReservation.findUniqueOrThrow({ where: { id: id("hold_sent") } })).status).toBe("RESERVED");
    expect(await db.supplierAuditEvent.count({ where: { entityId: id("po_sent") } })).toBe(0);
  });

  it("refuses PO-linked receipt submission and acceptance but permits rejection", async () => {
    const before = await db.supplierStockReceipt.count({ where: { supplierId } });
    const auditBefore = await db.supplierAuditEvent.count({ where: { principalId } });
    await expect(submitSupplierStockReceipt(db, { supplierId, authorization: supplierAuthorization, productId, locationId,
      lotCode: id("new_lot"), quantityMilli: 1000, purchaseOrderLineId: id("po_line_receipt") }))
      .rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    expect(await db.supplierStockReceipt.count({ where: { supplierId } })).toBe(before);
    expect(await db.supplierAuditEvent.count({ where: { principalId } })).toBe(auditBefore);
    await expect(reviewSupplierStockReceipt(db, { receiptId, decision: "ACCEPT", reviewReference: "synthetic", authorization: staffAuthorization }))
      .rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    expect((await db.supplierStockReceipt.findUniqueOrThrow({ where: { id: receiptId } })).status).toBe("PENDING_REVIEW");
    expect((await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: id("po_line_receipt") } })).receivedQuantity.toString()).toBe("0");
    expect(await db.stockLot.count({ where: { lotCode: id("pending_lot") } })).toBe(0);
    expect(await db.auditEvent.count({ where: { entityType: "SupplierStockReceipt", entityId: receiptId } })).toBe(0);
    await expect(reviewSupplierStockReceipt(db, { receiptId, decision: "REJECT", reviewReference: "synthetic",
      rejectionReason: "Unverified payment", authorization: staffAuthorization })).resolves.toMatchObject({ status: "REJECTED" });
  });

  it("refuses quality release of already-accepted PO-linked stock without recreating inventory", async () => {
    await expect(releaseQuarantinedStock(db, { lotId, authorization: staffAuthorization,
      qualityReference: "synthetic", inspectionNotes: "Synthetic inspection" })).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotId } });
    expect(lot.status).toBe("QUARANTINE"); expect(lot.quantityAvailable.toString()).toBe("0");
    expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: lotId, action: "STOCK_QUALITY_RELEASED" } })).toBe(0);
  });

  it("does not turn a linked supplier receipt into JATA stock by relabelling a legacy lot", async () => {
    // Simulate a legacy or out-of-band owner label, not an authorized transfer.
    await db.inventoryLocation.update({ where: { id: locationId }, data: { locationType: "PARTNER_HUB", custodianSupplierId: null } });
    await db.stockLot.update({ where: { id: lotId }, data: { stockOwnerType: "JATA", ownerSupplierId: null } });
    try {
      await expect(releaseQuarantinedStock(db, { lotId, authorization: staffAuthorization,
        qualityReference: "synthetic", inspectionNotes: "Synthetic inspection" }))
        .rejects.toThrow("does not verify transfer to JATA ownership");
      const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotId } });
      expect(lot.status).toBe("QUARANTINE"); expect(lot.quantityAvailable.toString()).toBe("0");
    } finally {
      await db.stockLot.update({ where: { id: lotId }, data: { stockOwnerType: "SUPPLIER", ownerSupplierId: supplierId } });
      await db.inventoryLocation.update({ where: { id: locationId }, data: { locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: supplierId } });
    }
  });

  it("does not prevent authorized safety write-off of already-available legacy stock", async () => {
    // Simulate a lot that was released before this boundary existed. The gate
    // must not automatically recreate, consume or repair it, but a controlled
    // decrease remains possible even though its linked payment is unverified.
    await db.stockLot.update({ where: { id: lotId }, data: { status: "AVAILABLE", quantityAvailable: "1",
      qualityReleasedAt: new Date(Date.now() - 1000), qualityReleasedByStaffUserId: staffId, qualityReleaseReference: "legacy-fixture" } });
    try {
      await expect(recordStockDecrease(db, { lotId, authorization: staffAuthorization, quantityMilli: 1000,
        reason: "Synthetic damaged goods", evidenceReference: "synthetic-disposal", idempotencyKey: decreaseKey }))
        .resolves.toEqual({ lotId, quantityRemainingMilli: 0, replayed: false });
      expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotId } })).quantityAvailable.toString()).toBe("0");
      expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: lotId, action: "STOCK_QUANTITY_DECREASED" } })).toBe(1);
    } finally {
      await db.stockMovement.deleteMany({ where: { lotId, type: "ADJUSTMENT", reference: "synthetic-disposal" } });
      await db.auditEvent.deleteMany({ where: { entityType: "StockLot", entityId: lotId, action: "STOCK_QUANTITY_DECREASED" } });
      await db.stockLot.update({ where: { id: lotId }, data: { status: "QUARANTINE", quantityAvailable: "0",
        qualityReleasedAt: null, qualityReleasedByStaffUserId: null, qualityReleaseReference: null } });
    }
  });

  it("still permits an unrelated, unlinked supplier receipt through inspection and quality release", async () => {
    const expiryAt = new Date(Date.now() + 86_400_000);
    const submitted = await submitSupplierStockReceipt(db, { supplierId, authorization: supplierAuthorization, productId, locationId,
      lotCode: id("unlinked_lot"), quantityMilli: 1000, expiryAt });
    expect((await db.supplierStockReceipt.findUniqueOrThrow({ where: { id: submitted.receiptId } })).purchaseOrderLineId).toBeNull();
    const reviewed = await reviewSupplierStockReceipt(db, { receiptId: submitted.receiptId, decision: "ACCEPT",
      reviewReference: "synthetic-inspection", authorization: staffAuthorization });
    expect(reviewed.status).toBe("ACCEPTED");
    if (!reviewed.stockLotId) throw new Error("Expected a quarantined synthetic lot");
    await expect(releaseQuarantinedStock(db, { lotId: reviewed.stockLotId, authorization: staffAuthorization,
      qualityReference: "synthetic-quality", inspectionNotes: "Synthetic inspection" }))
      .resolves.toMatchObject({ status: "AVAILABLE", releasedQuantityMilli: 1000 });
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: reviewed.stockLotId } });
    expect(lot.stockOwnerType).toBe("SUPPLIER"); expect(lot.ownerSupplierId).toBe(supplierId);
  });

  it("allows authorized draft cancellation and expiry to release unverified holds safely", async () => {
    for (const [kind, action, terminal] of [["cancel", "CANCEL", "RELEASED"], ["expire", "EXPIRE", "EXPIRED"]] as const) {
      const before = await db.supplierProduct.findUniqueOrThrow({ where: { id: offerId } });
      await expect(closeDraftCapacity(db, { authorization: staffAuthorization, purchaseOrderId: id(`po_${kind}`), action }))
        .resolves.toMatchObject({ status: "CANCELLED" });
      expect((await db.supplierCapacityReservation.findUniqueOrThrow({ where: { id: id(`hold_${kind}`) } })).status).toBe(terminal);
      expect((await db.supplierProduct.findUniqueOrThrow({ where: { id: offerId } })).allocatedQuantity.toString())
        .toBe(before.allocatedQuantity.sub(1).toString());
    }
  });
});
