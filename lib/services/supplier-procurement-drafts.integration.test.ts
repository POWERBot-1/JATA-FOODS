import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Only the payment boundary is mocked here so the existing synthetic tests can
// exercise capacity mechanics. These tests do not prove payment verification.
// The separate payment-evidence-gate suite exercises the real closed boundary.
vi.mock("./payment-evidence", () => ({ requireVerifiedPayment: vi.fn().mockResolvedValue(undefined) }));

import { createDbClient } from "../db";
import { createSupplierProcurementDrafts } from "./supplier-procurement-drafts";
import { closeDraftCapacity, reconcileSupplierCapacity } from "./supplier-capacity";
import { hashSessionToken } from "./staff-sessions";
import { hashCommerceSessionToken } from "./commerce-session-crypto";
import { acknowledgeOwnPurchaseOrder } from "./supplier-order-acknowledgement";
import { submitSupplierStockReceipt, updateOwnSupplierOffer } from "./supplier-commerce";
import { reviewSupplierStockReceipt } from "./review-supplier-stock-receipt";
import { releaseQuarantinedStock } from "./stock-quality-release";
import { revokeSupplierMembership } from "./supplier-memberships";
import { upsertSupplierOffer } from "./upsert-supplier-offer";
import { reconcileCommerceOrder } from "./commerce-integrity";

// Synthetic PAID status is not verified payment evidence or production authorization.
const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const now = new Date();
const mfaVerifiedAt = new Date(now.getTime() - 1_000);
const staffId = `proc_staff_${stamp}`;
const sessionId = `proc_session_${stamp}`;
const buyerId = `proc_buyer_${stamp}`;
const siteId = `proc_site_${stamp}`;
const categoryId = `proc_category_${stamp}`, receiptLocationId = `proc_receipt_location_${stamp}`;
const productIds = [`proc_product_a_${stamp}`, `proc_product_b_${stamp}`, `proc_product_c_${stamp}`];
// Deliberately share the first eight characters, as real generated IDs can.
const supplierIds = [`supplier_shared_a_${stamp}`, `supplier_shared_b_${stamp}`];
const orderIds: string[] = [];
const token = randomBytes(32).toString("base64url");
const supplierToken = randomBytes(32).toString("base64url");
const supplierPrincipalId = `capacity_supplier_principal_${stamp}`, supplierSessionId = `capacity_supplier_session_${stamp}`;
const supplierMembershipId = `capacity_supplier_member_${stamp}`;
const supplierAuthorization = { sessionToken: supplierToken, sessionId: supplierSessionId, principalId: supplierPrincipalId,
  principalVersion: 0, membershipId: supplierMembershipId, membershipVersion: 0 };
const authorization = { sessionToken: token, sessionId, staffUserId: staffId, staffVersion: 0 };
const context = { authorization };

async function order(kind: string, lines: Array<{ productId: string; quantity: string }>) {
  const id = `proc_order_${kind}_${stamp}`;
  orderIds.push(id);
  const lineIds = lines.map((_, index) => `proc_line_${kind}_${index}_${stamp}`);
  const total = lines.reduce((sum, line) => sum + Number(line.quantity) * 10, 0);
  await db.customerOrder.create({ data: {
    id, orderNumber: id, buyerId, deliverySiteId: siteId, status: "PAID", currency: "KES",
    subtotal: total.toFixed(2), total: total.toFixed(2),
    lines: { create: lines.map((line, index) => ({
      id: lineIds[index], productId: line.productId, quantity: line.quantity,
      unitPrice: "10", lineTotal: (Number(line.quantity) * 10).toFixed(2), fulfilmentMode: "SUPPLIER_DIRECT" as const,
    })) },
  } });
  return { id, lineIds };
}

describe.skipIf(!enabled)("PostgreSQL supplier procurement draft integrity", () => {
  beforeAll(async () => {
    await db.staffUser.create({ data: {
      id: staffId, email: `procurement-${stamp}@example.invalid`, displayName: "Synthetic staff",
      role: "OWNER", status: "ACTIVE", mfaEnforced: true, commerceCapabilities: ["PROCUREMENT_DRAFT", "CAPACITY_MANAGE", "OFFER_WRITE", "RECEIPT_REVIEW", "STOCK_QUALITY", "SUPPLIER_MEMBER_MANAGE"],
      mfaCredential: { create: { encryptedSecret: "synthetic-only", encryptionKeyVersion: "test",
        verifiedAt: new Date(now.getTime() - 3_600_000), enabledAt: new Date(now.getTime() - 3_600_000) } },
    } });
    await db.staffSession.create({ data: { id: sessionId, staffUserId: staffId, tokenHash: hashSessionToken(token),
      mfaVerifiedAt, expiresAt: new Date(now.getTime() + 3_600_000) } });
    await db.buyer.create({ data: { id: buyerId, legalName: "Synthetic buyer", businessType: "TEST", status: "ACTIVE" } });
    await db.deliverySite.create({ data: { id: siteId, buyerId, label: "Synthetic site", county: "TEST", locality: "TEST", addressText: "TEST" } });
    await db.productCategory.create({ data: { id: categoryId, name: `Procurement test ${stamp}`, slug: `procurement-${stamp}` } });
    for (const id of productIds) {
      await db.product.create({ data: { id, categoryId, sku: id, name: "Synthetic product", baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
    }
    for (const id of supplierIds) {
      await db.supplier.create({ data: { id, legalName: "Synthetic supplier", supplierType: "TEST", phoneE164: `fixture-${id}`,
        county: "TEST", locality: "TEST", status: "APPROVED", foodSafetyVerified: true,
        foodSafetyValidUntil: new Date(now.getTime() + 86_400_000) } });
      for (const productId of productIds) {
        await db.supplierProduct.create({ data: { supplierId: id, productId, unitCost: "10", currency: "KES",
          minimumOrderQty: "1", available: true, availableQuantity: "10", capacityQuantity: "10", lastAvailabilityConfirmedAt: now,
          priceValidUntil: new Date(now.getTime() + 86_400_000) } });
      }
    }
    await db.inventoryLocation.create({ data: { id: receiptLocationId, name: "fixture supplier warehouse", locationType: "SUPPLIER_WAREHOUSE",
      county: "TEST", isActive: true, custodianSupplierId: supplierIds[0] } });
    await db.commercePrincipal.create({ data: { id: supplierPrincipalId, kind: "SUPPLIER", status: "ACTIVE" } });
    await db.commerceSession.create({ data: { id: supplierSessionId, principalId: supplierPrincipalId,
      tokenHash: hashCommerceSessionToken(supplierToken), assurance: "MFA_VERIFIED",
      authenticatedAt: new Date(now.getTime()-1000), expiresAt: new Date(now.getTime()+3600_000) } });
    await db.supplierMembership.create({ data: { id: supplierMembershipId, supplierId: supplierIds[0], principalId: supplierPrincipalId,
      status: "ACTIVE", role: "ORDER_MANAGER", capabilities: ["ORDER_ACKNOWLEDGE", "OFFER_WRITE", "INVENTORY_WRITE"],
      approvedAt: new Date(now.getTime()-1000), approvalRef: "fixture-approval" } });
  });

  afterAll(async () => {
    const pos = await db.purchaseOrder.findMany({ where: { customerOrderId: { in: orderIds } }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "PurchaseOrder", entityId: { in: pos.map(po => po.id) } } });
    const receipts = await db.supplierStockReceipt.findMany({ where: { supplierId: supplierIds[0] }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "SupplierStockReceipt", entityId: { in: receipts.map(receipt => receipt.id) } } });
    await db.supplierStockReceipt.deleteMany({ where: { supplierId: supplierIds[0] } });
    const lots = await db.stockLot.findMany({ where: { locationId: receiptLocationId }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "StockLot", entityId: { in: lots.map(lot => lot.id) } } });
    await db.stockMovement.deleteMany({ where: { lotId: { in: lots.map(lot => lot.id) } } });
    await db.stockLot.deleteMany({ where: { id: { in: lots.map(lot => lot.id) } } });
    await db.inventoryLocation.deleteMany({ where: { id: receiptLocationId } });
    await db.supplierCapacityReservation.deleteMany({ where: { purchaseOrderId: { in: pos.map(po => po.id) } } });
    await db.purchaseOrder.deleteMany({ where: { customerOrderId: { in: orderIds } } });
    await db.customerOrder.deleteMany({ where: { id: { in: orderIds } } });
    await db.supplierAuditEvent.deleteMany({ where: { principalId: supplierPrincipalId } });
    await db.auditEvent.deleteMany({ where: { entityType: "SupplierMembership", entityId: supplierMembershipId } });
    await db.supplierMembership.deleteMany({ where: { principalId: supplierPrincipalId } });
    await db.commerceSession.deleteMany({ where: { principalId: supplierPrincipalId } });
    await db.commercePrincipal.deleteMany({ where: { id: supplierPrincipalId } });
    await db.supplierProduct.deleteMany({ where: { supplierId: { in: supplierIds } } });
    await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    await db.product.deleteMany({ where: { id: { in: productIds } } });
    await db.productCategory.deleteMany({ where: { id: categoryId } });
    await db.deliverySite.deleteMany({ where: { id: siteId } });
    await db.buyer.deleteMany({ where: { id: buyerId } });
    await db.staffSession.deleteMany({ where: { id: sessionId } });
    await db.staffUser.deleteMany({ where: { id: staffId } });
    await db.$disconnect();
  });

  it("rejects combined order lines above one offer while allowing the exact boundary", async () => {
    const excess = await order("excess", [{ productId: productIds[0], quantity: "6" }, { productId: productIds[0], quantity: "6" }]);
    await expect(createSupplierProcurementDrafts(db, { ...context, customerOrderId: excess.id, planKey: `excess_${stamp}`,
      assignments: excess.lineIds.map(orderLineId => ({ orderLineId, supplierId: supplierIds[0] })) })).rejects.toThrow("Combined quantity");
    expect(await db.purchaseOrder.count({ where: { customerOrderId: excess.id } })).toBe(0);

    const boundary = await order("boundary", [{ productId: productIds[0], quantity: "5" }, { productId: productIds[0], quantity: "5" }]);
    const result = await createSupplierProcurementDrafts(db, { ...context, customerOrderId: boundary.id, planKey: `boundary_${stamp}`,
      assignments: boundary.lineIds.map(orderLineId => ({ orderLineId, supplierId: supplierIds[0] })) });
    expect(result.reused).toBe(false);
    expect(result.purchaseOrders).toHaveLength(1);
    expect(result.purchaseOrders[0]).toMatchObject({ lineCount: 2, totalKes: "100" });
    await closeDraftCapacity(db, { authorization, purchaseOrderId: result.purchaseOrders[0].id, action: "CANCEL" });
  });

  it("replays only the original assignments and unchanged line and offer snapshot", async () => {
    const source = await order("replay", [{ productId: productIds[0], quantity: "2" }, { productId: productIds[1], quantity: "2" }]);
    const assignments = source.lineIds.map((orderLineId, index) => ({ orderLineId, supplierId: supplierIds[index] }));
    const input = { ...context, customerOrderId: source.id, planKey: `replay_${stamp}`, assignments };
    const created = await createSupplierProcurementDrafts(db, input);
    expect(created.reused).toBe(false);
    expect(created.purchaseOrders).toHaveLength(2);
    const poNumbers = await db.purchaseOrder.findMany({ where: { customerOrderId: source.id }, select: { poNumber: true } });
    expect(new Set(poNumbers.map(po => po.poNumber)).size).toBe(2);
    expect((await createSupplierProcurementDrafts(db, input)).reused).toBe(true);
    await expect(createSupplierProcurementDrafts(db, { ...input, assignments: [
      { orderLineId: source.lineIds[0], supplierId: supplierIds[1] },
      { orderLineId: source.lineIds[1], supplierId: supplierIds[0] },
    ] })).rejects.toThrow("conflicts");
    await db.orderLine.update({ where: { id: source.lineIds[0] }, data: { quantity: "3" } });
    await expect(createSupplierProcurementDrafts(db, input)).rejects.toThrow("conflicts");
    await db.orderLine.update({ where: { id: source.lineIds[0] }, data: { quantity: "2" } });
    await db.supplierProduct.update({ where: { supplierId_productId: { supplierId: supplierIds[0], productId: productIds[0] } }, data: { unitCost: "11" } });
    try { await expect(createSupplierProcurementDrafts(db, input)).rejects.toThrow("conflicts"); }
    finally { await db.supplierProduct.update({ where: { supplierId_productId: { supplierId: supplierIds[0], productId: productIds[0] } }, data: { unitCost: "10" } }); }
    const pos = await db.purchaseOrder.findMany({ where: { customerOrderId: source.id }, select: { id: true } });
    expect(pos).toHaveLength(2);
    expect(await db.auditEvent.count({ where: { entityType: "PurchaseOrder", entityId: { in: pos.map(po => po.id) },
      action: "SUPPLIER_PROCUREMENT_DRAFT_CREATED" } })).toBe(2);
  });

  it("keeps distinct plan keys and suppliers with shared prefixes separate", async () => {
    const first = await order("key_a", [{ productId: productIds[0], quantity: "1" }]);
    const second = await order("key_b", [{ productId: productIds[0], quantity: "1" }]);
    const base = `shared_prefix_${stamp}`;
    const plan = (source: typeof first, planKey: string) => createSupplierProcurementDrafts(db, {
      ...context, customerOrderId: source.id, planKey, assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[0] }],
    });
    await plan(first, `${base}_a`);
    await plan(second, `${base}_b`);
    const pos = await db.purchaseOrder.findMany({ where: { customerOrderId: { in: [first.id, second.id] } }, select: { poNumber: true } });
    expect(new Set(pos.map(po => po.poNumber)).size).toBe(2);

    // A literal underscore in a plan key must not match another key through SQL LIKE.
    const third = await order("key_c", [{ productId: productIds[1], quantity: "1" }]);
    const fourth = await order("key_d", [{ productId: productIds[1], quantity: "1" }]);
    await plan(third, `literalX${stamp}`);
    await plan(fourth, `literal_${stamp}`);
  });

  it("does not create two different plans concurrently under the same plan key", async () => {
    const first = await order("race_a", [{ productId: productIds[0], quantity: "2" }]);
    const second = await order("race_b", [{ productId: productIds[1], quantity: "2" }]);
    const planKey = `same_plan_${stamp}`;
    const results = await Promise.allSettled([first, second].map((source, index) => createSupplierProcurementDrafts(db, {
      ...context, customerOrderId: source.id, planKey,
      assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[index] }],
    })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await db.purchaseOrder.count({ where: { customerOrderId: { in: [first.id, second.id] } } })).toBe(1);
    const loser = results[0].status === "rejected" ? first : second;
    const supplierId = loser === first ? supplierIds[0] : supplierIds[1];
    await expect(createSupplierProcurementDrafts(db, { ...context, customerOrderId: loser.id, planKey,
      assignments: [{ orderLineId: loser.lineIds[0], supplierId }] })).rejects.toThrow("conflicts");
  }, 15_000);
  it("reserves one shared offer atomically across competing plans and reconciles release", async () => {
    const first = await order("capacity_a", [{ productId: productIds[2], quantity: "7" }]);
    const second = await order("capacity_b", [{ productId: productIds[2], quantity: "7" }]);
    let announce!: () => void, resume!: () => void, reads = 0;
    const reached = new Promise<void>(resolve => { announce = resolve; });
    const proceed = new Promise<void>(resolve => { resume = resolve; });
    const gated = { $transaction: <T>(run: (tx: import("@/generated/prisma/client").Prisma.TransactionClient) => Promise<T>,
      options: { maxWait?: number; timeout?: number; isolationLevel?: import("@/generated/prisma/client").Prisma.TransactionIsolationLevel }) =>
      db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
        if (key !== "supplierProduct") return Reflect.get(target, key, receiver);
        return new Proxy(target.supplierProduct, { get(delegate, method, receiver2) {
          const original = Reflect.get(delegate, method, receiver2);
          if (method !== "findMany") return original;
          return async (...args: unknown[]) => { const result = await Reflect.apply(original, delegate, args);
            if (++reads === 2) { announce(); await proceed; } return result; };
        } });
      } })), { ...options, timeout: 15000 }) } as unknown as import("@/generated/prisma/client").PrismaClient;
    const plan = (client: import("@/generated/prisma/client").PrismaClient, source: typeof first, index: number) =>
      createSupplierProcurementDrafts(client, { ...context, customerOrderId: source.id, planKey: `capacity_${index}_${stamp}`,
        assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[0] }] });
    const firstResult = plan(gated, first, 0);
    await Promise.race([reached, firstResult.then(() => { throw new Error("Plan completed before the lock barrier"); })]);
    const secondResult = plan(db, second, 1);
    const settled = Promise.allSettled([firstResult, secondResult]);
    try {
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        const rows = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*)::bigint AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%SupplierProduct%' AND cardinality(pg_blocking_pids(pid)) > 0`;
        waiting = Number(rows[0].count) > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
    } finally { resume(); }
    const results = await settled;
    const winners = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof createSupplierProcurementDrafts>>> => r.status === "fulfilled");
    expect(winners).toHaveLength(1);
    const offer = await db.supplierProduct.findUniqueOrThrow({ where: { supplierId_productId: { supplierId: supplierIds[0], productId: productIds[2] } } });
    expect(offer.allocatedQuantity.toString()).toBe("7");
    expect(await reconcileSupplierCapacity(db, authorization, offer.id)).toMatchObject({ status: "OK", reserved: "7.000", remaining: "3.000" });
    await closeDraftCapacity(db, { authorization, purchaseOrderId: winners[0].value.purchaseOrders[0].id, action: "CANCEL" });
    expect(await reconcileSupplierCapacity(db, authorization, offer.id)).toMatchObject({ status: "OK", released: "7.000", remaining: "10.000" });
    await expect(closeDraftCapacity(db, { authorization, purchaseOrderId: winners[0].value.purchaseOrders[0].id, action: "CANCEL" })).rejects.toThrow();
  }, 20000);

  it("expires only an expired draft hold, rejects offer reductions below holds, and rolls back an audit failure", async () => {
    const source = await order("expiry", [{ productId: productIds[2], quantity: "2" }]);
    const request = { ...context, customerOrderId: source.id, planKey: `expiry_${stamp}`,
      assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[0] }] };
    const created = await createSupplierProcurementDrafts(db, request);
    const poId = created.purchaseOrders[0].id;
    await expect(closeDraftCapacity(db, { authorization, purchaseOrderId: poId, action: "EXPIRE" })).rejects.toThrow("not expired");
    const offerInput = { supplierId: supplierIds[0], productId: productIds[2], unitCostMinor: 1000,
      minimumOrderQtyMilli: 1000, leadTimeHours: 2, available: true, availableQuantityMilli: 1000,
      capacityQuantityMilli: 1000, coldChainCapable: false, priceValidUntil: new Date(Date.now()+86400_000) };
    await expect(updateOwnSupplierOffer(db, { ...offerInput, authorization: supplierAuthorization })).rejects.toThrow("below reserved");
    await expect(upsertSupplierOffer(db, { ...offerInput, authorization })).rejects.toThrow("below reserved");
    await expect(updateOwnSupplierOffer(db, { ...offerInput, authorization: { ...supplierAuthorization, principalVersion: 99 } })).rejects.toThrow();
    await db.supplierCapacityReservation.updateMany({ where: { purchaseOrderId: poId }, data: { expiresAt: new Date(Date.now()-1000) } });
    await expect(closeDraftCapacity(db, { authorization, purchaseOrderId: poId, action: "EXPIRE" })).resolves.toMatchObject({ status: "CANCELLED" });
    expect(await db.supplierCapacityReservation.findFirst({ where: { purchaseOrderId: poId }, select: { status: true } })).toEqual({ status: "EXPIRED" });

    const rollback = await order("rollback", [{ productId: productIds[2], quantity: "2" }]);
    const offer = await db.supplierProduct.findUniqueOrThrow({ where: { supplierId_productId: { supplierId: supplierIds[0], productId: productIds[2] } } });
    const failing = { $transaction: <T>(run: (tx: import("@/generated/prisma/client").Prisma.TransactionClient) => Promise<T>, options: never) =>
      db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
        if (key !== "auditEvent") return Reflect.get(target, key, receiver);
        return new Proxy(target.auditEvent, { get(delegate, method, receiver2) {
          if (method === "create") return () => { throw new Error("synthetic audit failure"); };
          return Reflect.get(delegate, method, receiver2);
        } });
      } })), options) } as unknown as import("@/generated/prisma/client").PrismaClient;
    await expect(createSupplierProcurementDrafts(failing, { ...context, customerOrderId: rollback.id, planKey: `rollback_${stamp}`,
      assignments: [{ orderLineId: rollback.lineIds[0], supplierId: supplierIds[0] }] })).rejects.toThrow("synthetic audit failure");
    expect(await db.purchaseOrder.count({ where: { customerOrderId: rollback.id } })).toBe(0);
    expect((await db.supplierProduct.findUniqueOrThrow({ where: { id: offer.id } })).allocatedQuantity.toString()).toBe(offer.allocatedQuantity.toString());
  });

  it("commits capacity on an authenticated supplier acknowledgement and never releases it afterward", async () => {
    const source = await order("commit", [{ productId: productIds[2], quantity: "2" }]);
    const created = await createSupplierProcurementDrafts(db, { ...context, customerOrderId: source.id, planKey: `commit_${stamp}`,
      assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[0] }] });
    const poId = created.purchaseOrders[0].id;
    // Test-only direct transition: no send/approval provider is enabled.
    await db.purchaseOrder.update({ where: { id: poId }, data: { status: "SENT" } });
    const ack = { purchaseOrderId: poId, supplierId: supplierIds[0], authorization: supplierAuthorization, acknowledgementReference: "fixture" };
    await expect(acknowledgeOwnPurchaseOrder(db, { ...ack, authorization: { ...supplierAuthorization, sessionToken: "X".repeat(43) } })).rejects.toThrow();
    await expect(acknowledgeOwnPurchaseOrder(db, { ...ack, supplierId: supplierIds[1] })).rejects.toThrow();
    await expect(acknowledgeOwnPurchaseOrder(db, ack)).resolves.toEqual({ purchaseOrderId: poId, status: "ACKNOWLEDGED" });
    const hold = await db.supplierCapacityReservation.findFirstOrThrow({ where: { purchaseOrderId: poId } });
    expect(hold.status).toBe("COMMITTED");
    await expect(closeDraftCapacity(db, { authorization, purchaseOrderId: poId, action: "CANCEL" })).rejects.toThrow();
    await expect(closeDraftCapacity(db, { authorization, purchaseOrderId: poId, action: "EXPIRE" })).rejects.toThrow();
    expect(await reconcileSupplierCapacity(db, authorization, hold.supplierProductId)).toMatchObject({ status: "OK", committed: "2.000" });
    const poLine = await db.purchaseOrderLine.findFirstOrThrow({ where: { purchaseOrderId: poId } });
    const receiptInput = { supplierId: supplierIds[0], authorization: supplierAuthorization,
      productId: productIds[2], locationId: receiptLocationId, lotCode: `capacity-receipt-${stamp}`,
      quantityMilli: 2000, purchaseOrderLineId: poLine.id, expiryAt: new Date(Date.now()+86400_000) };
    // A partner-hub label does not authorize placing stock in another supplier's custody.
    await db.inventoryLocation.update({ where: { id: receiptLocationId }, data: { locationType: "PARTNER_HUB", custodianSupplierId: supplierIds[1] } });
    try {
      await expect(submitSupplierStockReceipt(db, receiptInput)).rejects.toThrow("location is not eligible");
    } finally {
      await db.inventoryLocation.update({ where: { id: receiptLocationId }, data: { locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: supplierIds[0] } });
    }
    const declaration = await submitSupplierStockReceipt(db, receiptInput);
    await expect(reviewSupplierStockReceipt(db, { receiptId: declaration.receiptId, decision: "ACCEPT", reviewReference: "fixture",
      authorization: { ...authorization, sessionToken: "X".repeat(43) } })).rejects.toThrow();
    await db.inventoryLocation.update({ where: { id: receiptLocationId }, data: { locationType: "PARTNER_HUB", custodianSupplierId: supplierIds[1] } });
    try {
      await expect(reviewSupplierStockReceipt(db, { receiptId: declaration.receiptId, decision: "ACCEPT", reviewReference: "fixture", authorization }))
        .rejects.toThrow("custody");
      const drift = await reconcileCommerceOrder(db, { authorization, orderId: source.id });
      expect(drift.issues).toContainEqual({ code: "RECEIPT_SCOPE_MISMATCH", entityId: declaration.receiptId });
      expect((await db.supplierStockReceipt.findUniqueOrThrow({ where: { id: declaration.receiptId } })).status).toBe("PENDING_REVIEW");
    } finally {
      await db.inventoryLocation.update({ where: { id: receiptLocationId }, data: { locationType: "SUPPLIER_WAREHOUSE", custodianSupplierId: supplierIds[0] } });
    }
    const received = await reviewSupplierStockReceipt(db, { receiptId: declaration.receiptId, decision: "ACCEPT",
      reviewReference: "fixture-inspection", authorization });
    expect(received.status).toBe("ACCEPTED");
    const receivedLot = await db.stockLot.findUniqueOrThrow({ where: { id: received.stockLotId! } });
    expect(receivedLot.status).toBe("QUARANTINE"); expect(receivedLot.quantityAvailable.toString()).toBe("0");
    const qualityInput = { lotId: receivedLot.id, authorization, qualityReference: "fixture-quality", inspectionNotes: "Synthetic inspected receipt" };
    await db.supplierStockReceipt.update({ where: { id: declaration.receiptId }, data: { temperatureMilliC: 1000 } });
    try {
      await expect(releaseQuarantinedStock(db, qualityInput)).rejects.toThrow("receipt does not match");
      expect((await db.stockLot.findUniqueOrThrow({ where: { id: receivedLot.id } })).quantityAvailable.toString()).toBe("0");
    } finally {
      await db.supplierStockReceipt.update({ where: { id: declaration.receiptId }, data: { temperatureMilliC: null } });
    }
    await expect(releaseQuarantinedStock(db, qualityInput)).resolves.toEqual({ lotId: receivedLot.id, releasedQuantityMilli: 2000, status: "AVAILABLE" });
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: receivedLot.id } })).stockOwnerType).toBe("SUPPLIER");
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).status).toBe("RECEIVED");
    await expect(closeDraftCapacity(db, { authorization, purchaseOrderId: poId, action: "CANCEL" })).rejects.toThrow();
    expect(await reconcileSupplierCapacity(db, authorization, hold.supplierProductId)).toMatchObject({ status: "OK", committed: "2.000" });
    const report = await reconcileCommerceOrder(db, { authorization, orderId: source.id });
    expect(report.status).toBe("BLOCKED");
    expect(report.issues).toContainEqual({ code: "PAYMENT_EVIDENCE_UNVERIFIED", entityId: source.id });
    await db.purchaseOrderLine.update({ where: { id: poLine.id }, data: { receivedQuantity: "1" } });
    try {
      const drift = await reconcileCommerceOrder(db, { authorization, orderId: source.id });
      expect(drift.issues).toContainEqual({ code: "RECEIPT_QUANTITY_MISMATCH", entityId: poLine.id });
      expect((await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: poLine.id } })).receivedQuantity.toString()).toBe("1");
    } finally { await db.purchaseOrderLine.update({ where: { id: poLine.id }, data: { receivedQuantity: "2" } }); }
  });

  it("reports drift deterministically and blocks ordinary capacity allocation without repairing it", async () => {
    const offer = await db.supplierProduct.findUniqueOrThrow({ where: { supplierId_productId: { supplierId: supplierIds[1], productId: productIds[2] } } });
    await db.supplierProduct.update({ where: { id: offer.id }, data: { allocatedQuantity: "1" } });
    try {
      const report = await reconcileSupplierCapacity(db, authorization, offer.id);
      expect(report.status).toBe("BLOCKED"); expect(report.issues).toContain(`ALLOCATED_MISMATCH:${offer.id}`);
      const source = await order("drift", [{ productId: productIds[2], quantity: "2" }]);
      await expect(createSupplierProcurementDrafts(db, { ...context, customerOrderId: source.id, planKey: `drift_${stamp}`,
        assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[1] }] })).rejects.toThrow("reconciliation blocked");
      expect((await db.supplierProduct.findUniqueOrThrow({ where: { id: offer.id } })).allocatedQuantity.toString()).toBe("1");
    } finally { await db.supplierProduct.update({ where: { id: offer.id }, data: { allocatedQuantity: "0" } }); }
  });

  it("serializes supplier membership revocation with an offer mutation", async () => {
    let announce!: () => void, resume!: () => void;
    const reached = new Promise<void>(resolve => { announce = resolve; });
    const proceed = new Promise<void>(resolve => { resume = resolve; });
    const gated = { $transaction: <T>(run: (tx: import("@/generated/prisma/client").Prisma.TransactionClient) => Promise<T>,
      options: { maxWait?: number; timeout?: number; isolationLevel?: import("@/generated/prisma/client").Prisma.TransactionIsolationLevel }) => db.$transaction(tx => run(new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== "supplierProduct") return Reflect.get(target, key, receiver);
          return new Proxy(target.supplierProduct, { get(delegate, method, receiver2) {
            const original = Reflect.get(delegate, method, receiver2);
            if (method !== "findUnique") return original;
            return async (...args: unknown[]) => { const result = await Reflect.apply(original, delegate, args); announce(); await proceed; return result; };
          } });
        },
      })), { ...options, timeout: 15000 }) } as unknown as import("@/generated/prisma/client").PrismaClient;
    const input = { supplierId: supplierIds[0], productId: productIds[2], authorization: supplierAuthorization,
      unitCostMinor: 1000, minimumOrderQtyMilli: 1000, leadTimeHours: 2, available: true, availableQuantityMilli: 10000,
      capacityQuantityMilli: 10000, coldChainCapable: false, priceValidUntil: new Date(Date.now()+86400_000) };
    const operation = updateOwnSupplierOffer(gated, input);
    await Promise.race([reached, operation.then(() => { throw new Error("Mutation completed before the lock barrier"); })]);
    let revoked = false;
    const revocation = revokeSupplierMembership(db, { membershipId: supplierMembershipId, authorization }).then(() => { revoked = true; });
    try {
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        const rows = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*)::bigint AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%SupplierMembership%' AND cardinality(pg_blocking_pids(pid)) > 0`;
        waiting = Number(rows[0].count) > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true); expect(revoked).toBe(false);
    } finally { resume(); }
    await operation; await revocation;
    await expect(updateOwnSupplierOffer(db, input)).rejects.toThrow();
  }, 20000);

});
