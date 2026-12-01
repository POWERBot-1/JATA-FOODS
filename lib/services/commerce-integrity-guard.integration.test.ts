import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { createDbClient } from "../db";

// This suite runs ONLY after the review-only trigger SQL has been installed on
// a disposable CI database (or an explicitly named throwaway local clone).
const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const url = process.env.DATABASE_URL ?? "";
const localClone = /^postgresql:\/\/ci:ci@127\.0\.0\.1:5432\/jata_phase_e_guard_[a-f0-9]{16}\?schema=public$/.test(url);
const enabled = process.env.JATA_COMMERCE_GUARD_INTEGRATION === "1" &&
  ((process.env.GITHUB_ACTIONS === "true" && url === ciUrl) || localClone);
const db = createDbClient();

async function fixture(tx: Prisma.TransactionClient, options: { audit: boolean; balance: string }) {
  const id = randomUUID().replaceAll("-", "");
  const buyer = await tx.buyer.create({ data: { legalName: "guard fixture", businessType: "TEST", status: "ACTIVE" } });
  const tenant = await tx.commerceTenant.create({ data: { buyerId: buyer.id, status: "ACTIVE" } });
  const principal = await tx.commercePrincipal.create({ data: { kind: "CUSTOMER", status: "ACTIVE" } });
  await tx.buyerMembership.create({ data: { tenantId: tenant.id, buyerId: buyer.id, principalId: principal.id,
    role: "BUYER_BUYER", status: "ACTIVE", capabilities: ["ORDER_SUBMIT"], approvedAt: new Date(), approvalRef: "fixture" } });
  const site = await tx.deliverySite.create({ data: { buyerId: buyer.id, label: "fixture", county: "TEST", locality: "TEST", addressText: "TEST" } });
  const category = await tx.productCategory.create({ data: { name: `guard-${id}`, slug: `guard-${id}` } });
  const product = await tx.product.create({ data: { categoryId: category.id, sku: `guard-${id}`, name: "fixture", baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
  const location = await tx.inventoryLocation.create({ data: { name: "fixture", locationType: "TEST", county: "TEST", isActive: true } });
  const order = await tx.customerOrder.create({ data: { orderNumber: `guard-${id}`, buyerId: buyer.id, deliverySiteId: site.id,
    status: "CONFIRMED", subtotal: 2, total: 2, lines: { create: { productId: product.id, quantity: 2,
      unitPrice: 1, lineTotal: 2, fulfilmentMode: "JATA_STOCK" } } }, include: { lines: true } });
  const lot = await tx.stockLot.create({ data: { productId: product.id, locationId: location.id, lotCode: `guard-${id}`,
    stockOwnerType: "JATA", quantityReceived: 2, quantityAvailable: 1, quantityReserved: options.balance,
    status: "AVAILABLE", qualityReleasedAt: new Date(), qualityReleasedByStaffUserId: "synthetic", qualityReleaseReference: "fixture" } });
  const reservation = await tx.stockReservation.create({ data: { lotId: lot.id, locationId: location.id, orderLineId: order.lines[0].id,
    tenantId: tenant.id, buyerId: buyer.id, principalId: principal.id, quantity: 1, idempotencyKey: `guard-${id}`,
    expiresAt: new Date(Date.now()+600_000) } });
  if (options.audit) await tx.auditEvent.create({ data: { action: "BUYER_STOCK_RESERVED", entityType: "StockReservation", entityId: reservation.id } });
  return { productId: product.id, orderLineId: order.lines[0].id, orderId: order.id, id };
}

describe.skipIf(!enabled)("independent deferred commerce guards on disposable PostgreSQL", () => {
  afterAll(async () => { await db.$disconnect(); });
  it("accepts a consistent stock balance and audit, then rolls back the entire fixture", async () => {
    await expect(db.$transaction(async tx => {
      await fixture(tx, { audit: true, balance: "1" });
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
      throw new Error("intentional fixture rollback");
    })).rejects.toThrow("intentional fixture rollback");
  });
  it("rejects a direct reservation with a mismatched balance even when an audit exists", async () => {
    await expect(db.$transaction(async tx => {
      await fixture(tx, { audit: true, balance: "0" });
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
    })).rejects.toThrow("ci_stock_balance_mismatch");
  });
  it("rejects a balanced direct reservation without its audit event", async () => {
    await expect(db.$transaction(async tx => {
      await fixture(tx, { audit: false, balance: "1" });
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
    })).rejects.toThrow("ci_stock_scope_or_audit_mismatch");
  });
  it("rejects a forged supplier allocation with no matching capacity hold", async () => {
    await expect(db.$transaction(async tx => {
      const { productId, id } = await fixture(tx, { audit: true, balance: "1" });
      const supplier = await tx.supplier.create({ data: { legalName: "guard supplier", supplierType: "TEST", phoneE164: `fixture-${id}`,
        county: "TEST", locality: "TEST", status: "APPROVED" } });
      await tx.supplierProduct.create({ data: { supplierId: supplier.id, productId, unitCost: 1,
        available: true, availableQuantity: 10, capacityQuantity: 10, allocatedQuantity: 2 } });
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
    })).rejects.toThrow("ci_supplier_capacity_balance_mismatch");
  });
  it("rejects lowering an order line below existing reservations", async () => {
    await expect(db.$transaction(async tx => {
      const { orderLineId } = await fixture(tx, { audit: true, balance: "1" });
      await tx.orderLine.update({ where: { id: orderLineId }, data: { quantity: "0.5" } });
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
    })).rejects.toThrow("ci_order_line_overallocated");
  });
  it("rejects a cancelled PO that retains a reserved capacity hold", async () => {
    await expect(db.$transaction(async tx => {
      const { productId, orderId, id } = await fixture(tx, { audit: true, balance: "1" });
      const supplier = await tx.supplier.create({ data: { legalName: "guard supplier", supplierType: "TEST", phoneE164: `fixture-${id}`,
        county: "TEST", locality: "TEST", status: "APPROVED" } });
      const offer = await tx.supplierProduct.create({ data: { supplierId: supplier.id, productId, unitCost: 1,
        available: true, availableQuantity: 10, capacityQuantity: 10, allocatedQuantity: 1 } });
      const po = await tx.purchaseOrder.create({ data: { poNumber: `guard-po-${id}`, supplierId: supplier.id,
        customerOrderId: orderId, status: "DRAFT", total: 1, lines: { create: { productId, supplierProductId: offer.id,
          quantity: 1, unitCost: 1, lineTotal: 1 } } } });
      await tx.supplierCapacityReservation.create({ data: { purchaseOrderId: po.id, supplierProductId: offer.id, quantity: 1,
        expiresAt: new Date(Date.now()+600_000) } });
      await tx.auditEvent.create({ data: { action: "SUPPLIER_PROCUREMENT_DRAFT_CREATED", entityType: "PurchaseOrder", entityId: po.id } });
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "CANCELLED" } });
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
    })).rejects.toThrow("ci_supplier_capacity_scope_or_audit_mismatch");
  });
});
