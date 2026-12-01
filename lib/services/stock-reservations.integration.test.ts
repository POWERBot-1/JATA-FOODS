import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { hashCommerceSessionToken } from "./commerce-session-crypto";
import { hashSessionToken } from "./staff-sessions";
import { reconcileCommerceOrder } from "./commerce-integrity";
import { classifyStockLotOwnership } from "./classify-stock-ownership";
import { releaseQuarantinedStock } from "./stock-quality-release";
import { recordStockDecrease } from "./stock-adjustments";
import { loadBuyerAuthorizationContext } from "./buyer-memberships";
import { releaseStockReservation, reserveSupplierOrJataStock } from "./stock-reservations";
import type { BuyerAuthorization } from "./buyer-authorization";

const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const buyerId = `reservation_buyer_${stamp}`, tenantId = `reservation_tenant_${stamp}`;
const principalId = `reservation_principal_${stamp}`, membershipId = `reservation_member_${stamp}`;
const categoryId = `reservation_category_${stamp}`, productId = `reservation_product_${stamp}`;
const locationId = `reservation_location_${stamp}`, otherLocationId = `reservation_other_location_${stamp}`, siteId = `reservation_site_${stamp}`;
const orderId = `reservation_order_${stamp}`, staffId = `reservation_staff_${stamp}`;
const lineIds = Array.from({ length: 20 }, (_, n) => `reservation_line_${n}_${stamp}`);
const lotIds = Array.from({ length: 20 }, (_, n) => `reservation_lot_${n}_${stamp}`);
const token = randomBytes(32).toString("base64url");
const staffToken = randomBytes(32).toString("base64url"), staffSessionId = `reservation_staff_session_${stamp}`;
const staffAuthorization = { sessionToken: staffToken, sessionId: staffSessionId, staffUserId: staffId, staffVersion: 0 };
const decreaseKey = `stock_decrease_fixture_${stamp}`;
const decreaseKeys = [decreaseKey, `stock_decrease_history_${stamp}`, `stock_decrease_safety_${stamp}`,
  `stock_decrease_valid_${stamp}`, `stock_decrease_race_${stamp}`, `stock_decrease_nan_${stamp}`];
let verifiedDisposable = false;
let authorization: BuyerAuthorization;
async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expectedDir = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" || identity.dir !== expectedDir || identity.port !== 5432) {
    throw new Error("Stock reservation integration requires the verified disposable database");
  }
}
const expiry = () => new Date(Date.now() + 10 * 60_000);
const base = (lot: number, line: number, key: string, quantityMilli = 1000) => ({ authorization, tenantId,
  lotId: lotIds[lot], orderLineId: lineIds[line], idempotencyKey: `${key}-${stamp}`, quantityMilli, expiresAt: expiry() });

describe.skipIf(!enabled)("PostgreSQL buyer stock authorization and reservation integrity", () => {
  beforeAll(async () => {
    await verifyDisposable();
    verifiedDisposable = true;
    await db.staffUser.create({ data: { id: staffId, email: `${staffId}@example.invalid`, displayName: "fixture", role: "OWNER", status: "ACTIVE",
      commerceCapabilities: ["CAPACITY_MANAGE", "STOCK_OWNERSHIP", "STOCK_QUALITY", "STOCK_ADJUST"], mfaCredential: { create: { encryptedSecret: "fixture", encryptionKeyVersion: "fixture",
        verifiedAt: new Date(Date.now()-3600_000), enabledAt: new Date(Date.now()-3600_000) } } } });
    await db.staffSession.create({ data: { id: staffSessionId, staffUserId: staffId, tokenHash: hashSessionToken(staffToken),
      mfaVerifiedAt: new Date(Date.now()-1000), expiresAt: new Date(Date.now()+3600_000) } });
    await db.buyer.create({ data: { id: buyerId, legalName: "Fixture", businessType: "TEST", status: "ACTIVE" } });
    await db.commerceTenant.create({ data: { id: tenantId, buyerId, status: "ACTIVE" } });
    await db.commercePrincipal.create({ data: { id: principalId, kind: "CUSTOMER", status: "ACTIVE" } });
    await db.commerceSession.create({ data: { principalId, tokenHash: hashCommerceSessionToken(token), assurance: "PASSWORDLESS_VERIFIED",
      authenticatedAt: new Date(Date.now()-1000), expiresAt: new Date(Date.now()+3600_000) } });
    await db.buyerMembership.create({ data: { id: membershipId, principalId, tenantId, buyerId, status: "ACTIVE", role: "BUYER_BUYER",
      capabilities: ["ORDER_SUBMIT"], approvedAt: new Date(Date.now()-1000), approvalRef: "fixture" } });
    const context = await loadBuyerAuthorizationContext(db, token, tenantId);
    if (!context) throw new Error("Fixture authorization unavailable");
    authorization = { sessionToken: token, context };
    await db.deliverySite.create({ data: { id: siteId, buyerId, label: "Fixture", county: "TEST", locality: "TEST", addressText: "TEST", isActive: true } });
    await db.productCategory.create({ data: { id: categoryId, name: `Fixture ${stamp}`, slug: `reservation-${stamp}` } });
    await db.product.create({ data: { id: productId, categoryId, sku: productId, name: "Fixture", baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
    await db.inventoryLocation.create({ data: { id: locationId, name: "Fixture", locationType: "TEST", county: "TEST", isActive: true } });
    await db.inventoryLocation.create({ data: { id: otherLocationId, name: "Other fixture", locationType: "TEST", county: "TEST", isActive: true } });
    await db.customerOrder.create({ data: { id: orderId, orderNumber: orderId, buyerId, deliverySiteId: siteId, status: "CONFIRMED",
      subtotal: String(lineIds.length * 5), total: String(lineIds.length * 5),
      lines: { create: lineIds.map(id => ({ id, productId, quantity: "5", unitPrice: "1", lineTotal: "5", fulfilmentMode: "JATA_STOCK" as const })) } } });
    for (const id of lotIds) {
      const quarantined = id === lotIds[8];
      await db.stockLot.create({ data: { id, productId, locationId, lotCode: id, stockOwnerType: quarantined ? "UNCLASSIFIED" : "JATA",
        quantityReceived: "5", quantityAvailable: quarantined ? "0" : "5", status: quarantined ? "QUARANTINE" : "AVAILABLE",
        expiryAt: new Date(Date.now()+86400_000), qualityReleasedAt: quarantined ? null : new Date(Date.now()-1000),
        qualityReleasedByStaffUserId: quarantined ? null : staffId, qualityReleaseReference: quarantined ? null : "fixture-quality" } });
      if (quarantined) await db.stockMovement.create({ data: { lotId: id, locationId, type: "RECEIPT", quantity: "5", reference: `fixture-receipt-${stamp}` } });
    }
  });
  afterAll(async () => {
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    await verifyDisposable();
    await db.idempotencyRecord.deleteMany({ where: { scope: "stock.decrease.v1", key: { in: decreaseKeys } } });
    const reservations = await db.stockReservation.findMany({ where: { lotId: { in: lotIds } }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "StockReservation", entityId: { in: reservations.map(r => r.id) } } });
    await db.auditEvent.deleteMany({ where: { entityType: "StockLot", entityId: { in: lotIds } } });
    await db.stockMovement.deleteMany({ where: { lotId: { in: lotIds } } });
    await db.stockReservation.deleteMany({ where: { lotId: { in: lotIds } } });
    await db.stockLot.deleteMany({ where: { id: { in: lotIds } } });
    await db.customerOrder.deleteMany({ where: { id: orderId } });
    await db.inventoryLocation.deleteMany({ where: { id: { in: [locationId, otherLocationId] } } });
    await db.product.deleteMany({ where: { id: productId } });
    await db.productCategory.deleteMany({ where: { id: categoryId } });
    await db.deliverySite.deleteMany({ where: { id: siteId } });
    await db.buyerMembership.deleteMany({ where: { tenantId } });
    await db.commerceSession.deleteMany({ where: { principalId } });
    await db.commercePrincipal.deleteMany({ where: { id: principalId } });
    await db.commerceTenant.deleteMany({ where: { id: tenantId } });
    await db.buyer.deleteMany({ where: { id: buyerId } });
    await db.staffSession.deleteMany({ where: { id: staffSessionId } });
    await db.staffUser.deleteMany({ where: { id: staffId } });
    await db.$disconnect();
  });
  it("replays only the exact tenant, principal, line, lot, amount and expiry without double allocation", async () => {
    const input = base(0, 0, "replay", 1001);
    const first = await reserveSupplierOrJataStock(db, input);
    await expect(reserveSupplierOrJataStock(db, input)).resolves.toEqual(first);
    await expect(reserveSupplierOrJataStock(db, { ...input, orderLineId: lineIds[1] })).rejects.toThrow();
    await expect(reserveSupplierOrJataStock(db, { ...input, quantityMilli: 1000 })).rejects.toThrow();
    await expect(reserveSupplierOrJataStock(db, { ...input, expiresAt: new Date(input.expiresAt.getTime()+1) })).rejects.toThrow();
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[0] } });
    expect([lot.quantityAvailable.toString(), lot.quantityReserved.toString()]).toEqual(["3.999", "1.001"]);
    expect(await db.stockMovement.count({ where: { lotId: lot.id, type: "RESERVATION" } })).toBe(1);
  });
  it("reports order, scope, custody, quality and balance contradictions deterministically without repair", async () => {
    expect((await reconcileCommerceOrder(db, { authorization: staffAuthorization, orderId })).status).toBe("OK");
    const reservation = await db.stockReservation.findFirstOrThrow({ where: { lotId: lotIds[0] } });
    await db.orderLine.update({ where: { id: lineIds[0] }, data: { lineTotal: "6" } });
    await db.stockReservation.update({ where: { id: reservation.id }, data: { buyerId: null } });
    await expect(reserveSupplierOrJataStock(db, base(0,0,"unscoped-ledger"))).rejects.toThrow("ledger does not reconcile");
    await db.stockLot.update({ where: { id: lotIds[0] }, data: { quantityReserved: "2.001", status: "QUARANTINE" } });
    try {
      const first = await reconcileCommerceOrder(db, { authorization: staffAuthorization, orderId });
      const second = await reconcileCommerceOrder(db, { authorization: staffAuthorization, orderId });
      expect(first).toEqual(second); expect(first.status).toBe("BLOCKED");
      expect(first.issues.map(item => item.code)).toEqual(expect.arrayContaining([
        "ORDER_LINE_VALUE_MISMATCH", "ORDER_TOTAL_MISMATCH", "RESERVATION_SCOPE_MISMATCH", "LOT_BALANCE_MISMATCH", "ACTIVE_LOT_INELIGIBLE",
      ]));
      expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[0] } })).quantityReserved.toString()).toBe("2.001");
      await expect(reserveSupplierOrJataStock(db, base(0,0,"inconsistent"))).rejects.toThrow();
    } finally {
      await db.orderLine.update({ where: { id: lineIds[0] }, data: { lineTotal: "5" } });
      await db.stockReservation.update({ where: { id: reservation.id }, data: { buyerId } });
      await db.stockLot.update({ where: { id: lotIds[0] }, data: { quantityReserved: "1.001", status: "AVAILABLE" } });
    }
  });
  it("serializes competing order lines against one lot without oversell", async () => {
    const results = await Promise.allSettled([reserveSupplierOrJataStock(db, base(1, 1, "race-a", 4000)),
      reserveSupplierOrJataStock(db, base(1, 2, "race-b", 4000))]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[1] } });
    expect([lot.quantityAvailable.toString(), lot.quantityReserved.toString()]).toEqual(["1", "4"]);
    expect(await db.stockReservation.count({ where: { lotId: lot.id } })).toBe(1);
  });
  it("serializes different lots against a single line's quantity", async () => {
    const results = await Promise.allSettled([reserveSupplierOrJataStock(db, base(2, 3, "line-a", 4000)),
      reserveSupplierOrJataStock(db, base(3, 3, "line-b", 4000))]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.stockReservation.count({ where: { orderLineId: lineIds[3] } })).toBe(1);
  });
  it("blocks bad credentials, stale versions, missing capabilities and ineligible stock", async () => {
    await expect(reserveSupplierOrJataStock(db, { ...base(4,4,"bad-token"), authorization: { ...authorization, sessionToken: "X".repeat(43) } })).rejects.toThrow();
    await expect(reserveSupplierOrJataStock(db, { ...base(4,4,"bad-tenant"), tenantId: "other" })).rejects.toThrow();
    await db.buyerMembership.update({ where: { id: membershipId }, data: { version: { increment: 1 } } });
    await expect(reserveSupplierOrJataStock(db, base(4,4,"stale"))).rejects.toThrow();
    const context = await loadBuyerAuthorizationContext(db, token, tenantId); if (!context) throw new Error("context");
    authorization = { sessionToken: token, context };
    await db.buyerMembership.update({ where: { id: membershipId }, data: { capabilities: [] } });
    await expect(reserveSupplierOrJataStock(db, base(4,4,"capability"))).rejects.toThrow();
    await db.buyerMembership.update({ where: { id: membershipId }, data: { capabilities: ["ORDER_SUBMIT"] } });
    for (const data of [{ status: "QUARANTINE" as const }, { stockOwnerType: "UNCLASSIFIED" as const },
      { qualityReleaseReference: null }, { expiryAt: new Date(Date.now()-1000) }]) {
      const prior = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[4] } });
      await db.stockLot.update({ where: { id: lotIds[4] }, data });
      await expect(reserveSupplierOrJataStock(db, base(4,4,`bad-${Object.keys(data)[0]}`))).rejects.toThrow();
      await db.stockLot.update({ where: { id: lotIds[4] }, data: { status: prior.status, stockOwnerType: prior.stockOwnerType,
        qualityReleaseReference: prior.qualityReleaseReference, expiryAt: prior.expiryAt } });
    }
    expect(await db.stockReservation.count({ where: { lotId: lotIds[4] } })).toBe(0);
  });
  it("releases once, and never restores consumed or expired-lot inventory", async () => {
    const reserved = await reserveSupplierOrJataStock(db, base(5,5,"expire"));
    await db.stockReservation.update({ where: { id: reserved.reservationId }, data: { expiresAt: new Date(Date.now()-1000) } });
    const release = { authorization, tenantId, reservationId: reserved.reservationId };
    expect((await releaseStockReservation(db, release)).status).toBe("EXPIRED");
    await expect(releaseStockReservation(db, release)).resolves.toMatchObject({ status: "EXPIRED" });
    expect(await db.stockMovement.count({ where: { lotId: lotIds[5], type: "RELEASE" } })).toBe(1);
    const consumed = await reserveSupplierOrJataStock(db, base(6,6,"consumed"));
    await db.stockReservation.update({ where: { id: consumed.reservationId }, data: { status: "CONSUMED", consumedAt: new Date() } });
    await expect(releaseStockReservation(db, { authorization, tenantId, reservationId: consumed.reservationId })).rejects.toThrow();
    const expLot = await reserveSupplierOrJataStock(db, base(7,7,"expired-lot"));
    await db.stockLot.update({ where: { id: lotIds[7] }, data: { expiryAt: new Date(Date.now()-1000) } });
    await releaseStockReservation(db, { authorization, tenantId, reservationId: expLot.reservationId });
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[7] } });
    expect(lot.status).toBe("EXPIRED"); expect(lot.quantityAvailable.toString()).toBe("4");
  });
  it("never restores sellable quantity when quality or cold-chain evidence has become ineligible", async () => {
    const mutations = [
      { qualityReleaseReference: "  " },
      { qualityReleasedAt: new Date(Date.now() + 86400_000) },
      { qualityReleasedByStaffUserId: null },
      { temperatureC: null },
    ];
    for (let i = 0; i < mutations.length; i++) {
      const index = i + 9;
      const reserved = await reserveSupplierOrJataStock(db, base(index, index, `ineligible-release-${i}`));
      await db.stockLot.update({ where: { id: lotIds[index] }, data: mutations[i] });
      if (i === 3) await db.product.update({ where: { id: productId }, data: { requiresColdChain: true } });
      try {
        await releaseStockReservation(db, { authorization, tenantId, reservationId: reserved.reservationId });
        const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[index] } });
        expect(lot.quantityAvailable.toString()).toBe("4");
        expect(lot.quantityReserved.toString()).toBe("0");
        const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "StockReservation", entityId: reserved.reservationId,
          action: "BUYER_STOCK_RESERVATION_RELEASED" } });
        expect(audit.metadata).toMatchObject({ restoredToSellable: false });
      } finally {
        if (i === 3) await db.product.update({ where: { id: productId }, data: { requiresColdChain: false } });
      }
    }
  });
  it("blocks release instead of silently correcting corrupt lot or line balances", async () => {
    const lotReservation = await reserveSupplierOrJataStock(db, base(13, 13, "bad-lot-balance"));
    await db.stockLot.update({ where: { id: lotIds[13] }, data: { quantityAvailable: "5" } });
    await expect(releaseStockReservation(db, { authorization, tenantId, reservationId: lotReservation.reservationId }))
      .rejects.toThrow("ledger does not reconcile");
    expect((await db.stockReservation.findUniqueOrThrow({ where: { id: lotReservation.reservationId } })).status).toBe("ACTIVE");
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[13] } })).quantityAvailable.toString()).toBe("5");
    await db.stockLot.update({ where: { id: lotIds[13] }, data: { quantityAvailable: "4" } });
    await db.stockReservation.update({ where: { id: lotReservation.reservationId }, data: { expiresAt: new Date(Date.now()-1000) } });
    await expect(reserveSupplierOrJataStock(db, base(0, 13, "expired-on-another-lot"))).rejects.toThrow("Order line reservation ledger");
    expect((await releaseStockReservation(db, { authorization, tenantId, reservationId: lotReservation.reservationId })).status).toBe("EXPIRED");

    const lineReservation = await reserveSupplierOrJataStock(db, base(14, 14, "bad-line-balance"));
    await db.orderLine.update({ where: { id: lineIds[14] }, data: { quantity: "0.5" } });
    await expect(releaseStockReservation(db, { authorization, tenantId, reservationId: lineReservation.reservationId }))
      .rejects.toThrow("Order line reservation ledger");
    expect((await db.stockReservation.findUniqueOrThrow({ where: { id: lineReservation.reservationId } })).status).toBe("ACTIVE");
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[14] } })).quantityReserved.toString()).toBe("1");
    await db.orderLine.update({ where: { id: lineIds[14] }, data: { quantity: "5" } });
  });
  it("blocks allocating or restoring a balance inflated above its recorded decreases but permits a safety write-off", async () => {
    const reservationRequest = base(15, 15, "recorded-decrease");
    const reserved = await reserveSupplierOrJataStock(db, reservationRequest);
    await recordStockDecrease(db, { lotId: lotIds[15], authorization: staffAuthorization, quantityMilli: 1000,
      reason: "fixture damage", evidenceReference: "fixture-decrease", idempotencyKey: decreaseKeys[1] });
    // A legacy/out-of-band change has incorrectly recreated a written-off unit.
    await db.stockLot.update({ where: { id: lotIds[15] }, data: { quantityAvailable: "4" } });
    await expect(reserveSupplierOrJataStock(db, base(15, 16, "recorded-decrease-overstatement")))
      .rejects.toThrow("recorded stock decreases");
    await expect(reserveSupplierOrJataStock(db, reservationRequest)).rejects.toThrow("recorded stock decreases");
    const report = await reconcileCommerceOrder(db, { authorization: staffAuthorization, orderId });
    expect(report.status).toBe("BLOCKED");
    expect(report.issues).toContainEqual({ code: "LOT_RECORDED_DECREASE_MISMATCH", entityId: lotIds[15] });
    await expect(releaseStockReservation(db, { authorization, tenantId, reservationId: reserved.reservationId }))
      .rejects.toThrow("recorded stock decreases");
    const before = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[15] } });
    expect([before.quantityAvailable.toString(), before.quantityReserved.toString()]).toEqual(["4", "1"]);
    expect(await db.stockReservation.count({ where: { lotId: lotIds[15] } })).toBe(1);
    expect(await db.stockMovement.count({ where: { lotId: lotIds[15], type: "RESERVATION" } })).toBe(1);
    expect(await db.stockMovement.count({ where: { lotId: lotIds[15], type: "RELEASE" } })).toBe(0);
    expect(await db.auditEvent.count({ where: { entityType: "StockReservation", entityId: reserved.reservationId,
      action: "BUYER_STOCK_RESERVATION_RELEASED" } })).toBe(0);
    // Safety decreases are not a sellable restoration and remain possible;
    // they are not treated as repair of the underlying history.
    await expect(recordStockDecrease(db, { lotId: lotIds[15], authorization: staffAuthorization, quantityMilli: 500,
      reason: "additional fixture damage", evidenceReference: "fixture-safety", idempotencyKey: decreaseKeys[2] }))
      .resolves.toMatchObject({ quantityRemainingMilli: 3500, replayed: false });
    // A release that cannot restore sellable inventory remains available.
    await db.stockLot.update({ where: { id: lotIds[15] }, data: { qualityReleaseReference: null } });
    await expect(releaseStockReservation(db, { authorization, tenantId, reservationId: reserved.reservationId }))
      .resolves.toMatchObject({ status: "RELEASED" });
    const after = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[15] } });
    expect([after.quantityAvailable.toString(), after.quantityReserved.toString()]).toEqual(["3.5", "0"]);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "StockReservation", entityId: reserved.reservationId,
      action: "BUYER_STOCK_RESERVATION_RELEASED" } });
    expect(audit.metadata).toMatchObject({ restoredToSellable: false });
  });
  it("permits valid decreases and does not assume missing quantity was restored after an ineligible release", async () => {
    await recordStockDecrease(db, { lotId: lotIds[16], authorization: staffAuthorization, quantityMilli: 1000,
      reason: "fixture damage", evidenceReference: "valid-decrease", idempotencyKey: decreaseKeys[3] });
    const first = await reserveSupplierOrJataStock(db, base(16, 16, "valid-decrease"));
    await releaseStockReservation(db, { authorization, tenantId, reservationId: first.reservationId });
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[16] } })).quantityAvailable.toString()).toBe("4");
    const second = await reserveSupplierOrJataStock(db, base(16, 16, "no-restore"));
    await db.stockLot.update({ where: { id: lotIds[16] }, data: { qualityReleaseReference: null } });
    await releaseStockReservation(db, { authorization, tenantId, reservationId: second.reservationId });
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[16] } })).quantityAvailable.toString()).toBe("3");
    const report = await reconcileCommerceOrder(db, { authorization: staffAuthorization, orderId });
    expect(report.issues).not.toContainEqual({ code: "LOT_RECORDED_DECREASE_MISMATCH", entityId: lotIds[16] });
    // Simulate externally restored fixture evidence, not a production reinspection workflow.
    await db.stockLot.update({ where: { id: lotIds[16] }, data: { qualityReleaseReference: "fixture-quality" } });
    await expect(reserveSupplierOrJataStock(db, base(16, 16, "less-than-received"))).resolves.toMatchObject({ status: "ACTIVE" });
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[16] } })).quantityAvailable.toString()).toBe("2");
  });
  it("fails closed on ambiguous non-positive or differently located adjustment history", async () => {
    const movement = await db.stockMovement.create({ data: { lotId: lotIds[17], locationId, type: "ADJUSTMENT",
      quantity: "0", reference: "legacy-ambiguous" } });
    for (const quantity of ["0", "-1"]) {
      await db.stockMovement.update({ where: { id: movement.id }, data: { quantity } });
      await expect(reserveSupplierOrJataStock(db, base(17, 17, `ambiguous-${quantity}`)))
        .rejects.toThrow("recorded stock decreases");
    }
    // Keep the arithmetic within the bound; only the location is contradictory.
    await db.stockLot.update({ where: { id: lotIds[17] }, data: { quantityAvailable: "4.5" } });
    await db.stockMovement.update({ where: { id: movement.id }, data: { quantity: "0.5", locationId: otherLocationId } });
    await expect(reserveSupplierOrJataStock(db, base(17, 17, "wrong-movement-location")))
      .rejects.toThrow("recorded stock decreases");
    await db.stockMovement.update({ where: { id: movement.id }, data: { locationId } });
    await expect(reserveSupplierOrJataStock(db, base(17, 17, "valid-movement-location"))).resolves.toMatchObject({ status: "ACTIVE" });
  });
  it("serializes a recorded decrease against an allocation on the same lot", async () => {
    const outcomes = await Promise.allSettled([
      reserveSupplierOrJataStock(db, base(18, 18, "decrease-race", 4000)),
      recordStockDecrease(db, { lotId: lotIds[18], authorization: staffAuthorization, quantityMilli: 2000,
        reason: "fixture damage", evidenceReference: "race-decrease", idempotencyKey: decreaseKeys[4] }),
    ]);
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[18] } });
    const adjustments = await db.stockMovement.aggregate({ where: { lotId: lotIds[18], type: "ADJUSTMENT" }, _sum: { quantity: true } });
    expect(lot.quantityAvailable.add(lot.quantityReserved).add(adjustments._sum.quantity ?? 0).toString()).toBe("5");
    expect(await db.stockMovement.count({ where: { lotId: lotIds[18], type: "ADJUSTMENT" } })).toBe(outcomes[1].status === "fulfilled" ? 1 : 0);
  });
  it("rejects non-finite lot balances and adjustment sums", async () => {
    // PostgreSQL numeric accepts NaN; use only this suite's synthetic IDs.
    await db.$executeRaw`UPDATE "StockLot" SET "quantityAvailable" = 'NaN'::numeric WHERE id = ${lotIds[19]}`;
    await expect(reserveSupplierOrJataStock(db, base(19, 19, "nan-balance"))).rejects.toThrow();
    await expect(recordStockDecrease(db, { lotId: lotIds[19], authorization: staffAuthorization, quantityMilli: 1000,
      reason: "fixture damage", evidenceReference: "nan-decrease", idempotencyKey: decreaseKeys[5] })).rejects.toThrow();
    await db.stockLot.update({ where: { id: lotIds[19] }, data: { quantityAvailable: "5" } });
    const movement = await db.stockMovement.create({ data: { lotId: lotIds[19], locationId, type: "ADJUSTMENT",
      quantity: "1", reference: "legacy-nan" } });
    await db.$executeRaw`UPDATE "StockMovement" SET quantity = 'NaN'::numeric WHERE id = ${movement.id}`;
    await expect(reserveSupplierOrJataStock(db, base(19, 19, "nan-decrease"))).rejects.toThrow("recorded stock decreases");
  });
  it("rejects another buyer's order line even with a valid bearer and capability", async () => {
    const otherBuyer = `other_buyer_${stamp}`, otherSite = `other_site_${stamp}`, otherOrder = `other_order_${stamp}`, otherLine = `other_line_${stamp}`;
    await db.buyer.create({ data: { id: otherBuyer, legalName: "Other fixture", businessType: "TEST", status: "ACTIVE" } });
    await db.deliverySite.create({ data: { id: otherSite, buyerId: otherBuyer, label: "Other", county: "TEST", locality: "TEST", addressText: "TEST" } });
    await db.customerOrder.create({ data: { id: otherOrder, orderNumber: otherOrder, buyerId: otherBuyer, deliverySiteId: otherSite,
      status: "CONFIRMED", subtotal: "1", total: "1", lines: { create: { id: otherLine, productId, quantity: "1",
        unitPrice: "1", lineTotal: "1", fulfilmentMode: "JATA_STOCK" } } } });
    try {
      await expect(reserveSupplierOrJataStock(db, { ...base(4,8,"foreign"), orderLineId: otherLine })).rejects.toThrow();
      expect(await db.stockReservation.count({ where: { orderLineId: otherLine } })).toBe(0);
    } finally {
      await db.customerOrder.deleteMany({ where: { id: otherOrder } });
      await db.deliverySite.deleteMany({ where: { id: otherSite } });
      await db.buyer.deleteMany({ where: { id: otherBuyer } });
    }
  });
  it("rolls back stock and reservation rows if audit persistence fails", async () => {
    const before = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[4] } });
    const failing = { $transaction: <T>(run: (tx: import("@/generated/prisma/client").Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
        if (key !== "auditEvent") return Reflect.get(target, key, receiver);
        return new Proxy(target.auditEvent, { get(delegate, method, receiver2) {
          if (method === "create") return () => { throw new Error("synthetic audit failure"); };
          return Reflect.get(delegate, method, receiver2);
        } });
      } }))) } as unknown as PrismaClient;
    await expect(reserveSupplierOrJataStock(failing, base(4,8,"rollback"))).rejects.toThrow("synthetic audit failure");
    const after = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[4] } });
    expect(after.quantityAvailable.toString()).toBe(before.quantityAvailable.toString());
    expect(after.quantityReserved.toString()).toBe(before.quantityReserved.toString());
    expect(await db.stockReservation.count({ where: { idempotencyKey: `rollback-${stamp}` } })).toBe(0);
  });
  it("serializes membership revocation with a protected stock mutation", async () => {
    let announce!: () => void, resume!: () => void;
    const reached = new Promise<void>(resolve => { announce = resolve; });
    const proceed = new Promise<void>(resolve => { resume = resolve; });
    const gated = { $transaction: <T>(run: (tx: import("@/generated/prisma/client").Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
        if (key !== "stockLot") return Reflect.get(target, key, receiver);
        return new Proxy(target.stockLot, { get(delegate, method, receiver2) {
          const original = Reflect.get(delegate, method, receiver2);
          if (method !== "findUniqueOrThrow") return original;
          return async (...args: unknown[]) => { const result = await Reflect.apply(original, delegate, args); announce(); await proceed; return result; };
        } });
      } })), { timeout: 15000 }) } as unknown as PrismaClient;
    const operation = reserveSupplierOrJataStock(gated, base(4,8,"revocation"));
    await Promise.race([reached, operation.then(() => { throw new Error("Mutation completed before the lock barrier"); })]);
    let revoked = false;
    const revocation = db.buyerMembership.update({ where: { id: membershipId }, data: { status: "REVOKED", revokedAt: new Date(),
      version: { increment: 1 } } }).then(() => { revoked = true; });
    try {
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        const rows = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*)::bigint AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%BuyerMembership%' AND cardinality(pg_blocking_pids(pid)) > 0`;
        waiting = Number(rows[0].count) > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      expect(revoked).toBe(false);
    } finally { resume(); }
    await operation;
    await revocation;
    await expect(reserveSupplierOrJataStock(db, base(4,8,"after-revocation"))).rejects.toThrow();
    await db.buyerMembership.update({ where: { id: membershipId }, data: { status: "ACTIVE", revokedAt: null, version: { increment: 1 } } });
    const context = await loadBuyerAuthorizationContext(db, token, tenantId); if (!context) throw new Error("context");
    authorization = { sessionToken: token, context };
  }, 20000);

  it("requires explicit staff bearer grants for ownership, quality and stock adjustment writers", async () => {
    await expect(classifyStockLotOwnership(db, { lotId: lotIds[8], ownerType: "JATA",
      authorization: { ...staffAuthorization, sessionToken: "X".repeat(43) } })).rejects.toThrow();
    await classifyStockLotOwnership(db, { lotId: lotIds[8], ownerType: "JATA", authorization: staffAuthorization });
    await releaseQuarantinedStock(db, { lotId: lotIds[8], authorization: staffAuthorization,
      qualityReference: "fixture-quality", inspectionNotes: "Fixture inspection" });
    await recordStockDecrease(db, { lotId: lotIds[8], authorization: staffAuthorization, quantityMilli: 1000,
      reason: "fixture damage", evidenceReference: "fixture-evidence", idempotencyKey: decreaseKey });
    const lot = await db.stockLot.findUniqueOrThrow({ where: { id: lotIds[8] } });
    expect([lot.stockOwnerType, lot.status, lot.quantityAvailable.toString()]).toEqual(["JATA", "AVAILABLE", "4"]);
    expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: lot.id } })).toBe(3);
    // An out-of-band re-quarantine must not turn the original five units back
    // into sellable stock, even if the old quality fields were cleared.
    await db.stockLot.update({ where: { id: lot.id }, data: { status: "QUARANTINE", quantityAvailable: 0,
      qualityReleasedAt: null, qualityReleasedByStaffUserId: null, qualityReleaseReference: null } });
    await expect(releaseQuarantinedStock(db, { lotId: lot.id, authorization: staffAuthorization,
      qualityReference: "second-review", inspectionNotes: "Do not recreate stock" })).rejects.toThrow("receipt history");
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lot.id } })).quantityAvailable.toString()).toBe("0");
    await db.staffUser.update({ where: { id: staffId }, data: { commerceVersion: { increment: 1 } } });
    await expect(recordStockDecrease(db, { lotId: lotIds[8], authorization: staffAuthorization, quantityMilli: 1000,
      reason: "fixture damage", evidenceReference: "fixture-evidence", idempotencyKey: decreaseKey })).rejects.toThrow();
  });

});
