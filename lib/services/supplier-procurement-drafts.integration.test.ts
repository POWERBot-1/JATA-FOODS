import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { createSupplierProcurementDrafts } from "./supplier-procurement-drafts";

// Synthetic PAID status and staff/session rows are fixtures, not payment proof,
// authenticated staff, supplier stock reservation or production authorization.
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
const categoryId = `proc_category_${stamp}`;
const productIds = [`proc_product_a_${stamp}`, `proc_product_b_${stamp}`];
// Deliberately share the first eight characters, as real generated IDs can.
const supplierIds = [`supplier_shared_a_${stamp}`, `supplier_shared_b_${stamp}`];
const orderIds: string[] = [];
const context = { actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt, now };

type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };

function gatePlanReads(afterRead: () => Promise<void>): PrismaClient {
  return {
    $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>, options?: TransactionOptions) =>
      db.$transaction(tx => run(new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== "purchaseOrder") return Reflect.get(target, key, receiver);
          return new Proxy(target.purchaseOrder, {
            get(model, method, modelReceiver) {
              const original = Reflect.get(model, method, modelReceiver);
              if (method !== "findMany") return original;
              return async (...args: unknown[]) => {
                const result = await Reflect.apply(original, model, args);
                await afterRead();
                return result;
              };
            },
          });
        },
      })), options),
  } as unknown as PrismaClient;
}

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
      role: "PROCUREMENT", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "synthetic-only", encryptionKeyVersion: "test",
        verifiedAt: new Date(now.getTime() - 3_600_000), enabledAt: new Date(now.getTime() - 3_600_000) } },
    } });
    await db.staffSession.create({ data: { id: sessionId, staffUserId: staffId, tokenHash: stamp.padEnd(64, "0"),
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
          minimumOrderQty: "1", available: true, availableQuantity: "10", capacityQuantity: "10", lastAvailabilityConfirmedAt: now } });
      }
    }
  });

  afterAll(async () => {
    const pos = await db.purchaseOrder.findMany({ where: { customerOrderId: { in: orderIds } }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "PurchaseOrder", entityId: { in: pos.map(po => po.id) } } });
    await db.purchaseOrder.deleteMany({ where: { customerOrderId: { in: orderIds } } });
    await db.customerOrder.deleteMany({ where: { id: { in: orderIds } } });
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
    let arrivals = 0;
    let open!: () => void;
    const bothRead = new Promise<void>(resolve => { open = resolve; });
    const gatedDb = gatePlanReads(async () => { if (++arrivals === 2) open(); await bothRead; });
    const planKey = `same_plan_${stamp}`;
    const results = await Promise.allSettled([first, second].map((source, index) => createSupplierProcurementDrafts(gatedDb, {
      ...context, customerOrderId: source.id, planKey,
      assignments: [{ orderLineId: source.lineIds[0], supplierId: supplierIds[index] }],
    })));
    expect(arrivals).toBe(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await db.purchaseOrder.count({ where: { customerOrderId: { in: [first.id, second.id] } } })).toBe(1);
    const loser = results[0].status === "rejected" ? first : second;
    const supplierId = loser === first ? supplierIds[0] : supplierIds[1];
    await expect(createSupplierProcurementDrafts(db, { ...context, customerOrderId: loser.id, planKey,
      assignments: [{ orderLineId: loser.lineIds[0], supplierId }] })).rejects.toThrow("conflicts");
  }, 15_000);
});
