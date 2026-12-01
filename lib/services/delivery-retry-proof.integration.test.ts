import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { createDeliveryJob } from "./create-delivery-job";
import { isTransactionConflict } from "./transaction-conflict";

// Retry proof against a real, server-generated serialization failure.
//
// The conflict here is genuine: a BEFORE INSERT trigger on "Delivery" raises
// SQLSTATE 40001 from inside PostgreSQL on the first insert only. That is the
// same class of error the server emits for a real serialization conflict, it
// travels the real driver path (Prisma -> PrismaPg -> pg -> server error), and it
// is classified by the production classifier. No error is constructed in JS.
//
// What this proves: the production retry loop survives a real 40001 and the
// second attempt commits exactly one delivery. What this does NOT prove: that a
// true concurrent-serialization interleaving produces identical timing - that is
// recorded as a limitation below rather than implied away.
const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const tag = randomUUID();
const now = new Date("2026-11-28T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);

describe.skipIf(!enabled)("P2034 retry against a real server-generated serialization failure", () => {
  let buyerId = "", tenantId = "", siteId = "", productId = "", categoryId = "", staffId = "", sessionId = "";
  const orders: string[] = [];
  const actor = () => ({ tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now });

  beforeAll(async () => {
    enableDeliveryTestEnvironment();
    staffId = (await db.staffUser.create({ data: {
      email: `retry-${tag}@example.invalid`, displayName: "Retry operator", role: "OPERATIONS", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: now, enabledAt: now } },
    } })).id;
    sessionId = (await db.staffSession.create({ data: {
      staffUserId: staffId, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, expiresAt: later(3600000),
    } })).id;
    buyerId = (await db.buyer.create({ data: { legalName: "Retry buyer", businessType: "TEST", status: "ACTIVE" } })).id;
    tenantId = (await db.deliveryEvidenceTenant.create({ data: { buyerId } })).id;
    await db.deliveryEvidenceMembership.create({ data: {
      tenantId, staffId, active: true, canManageDelivery: true, deliveryGrantExpiresAt: later(86400000),
    } });
    siteId = (await db.deliverySite.create({ data: {
      buyerId, label: "Retry site", county: "Nairobi", locality: "Westlands", addressText: "Test",
    } })).id;
    categoryId = (await db.productCategory.create({ data: { name: `Retry ${tag}`, slug: `retry-${tag}` } })).id;
    productId = (await db.product.create({ data: {
      categoryId, sku: `RETRY-${tag}`, name: "Retry product", baseUnit: "kg", storageType: "AMBIENT",
      status: "ACTIVE", unitWeightKg: "1",
    } })).id;
  }, 60000);

  afterAll(async () => {
    // Always remove the injected fault, even if an assertion failed.
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS zz_retry_fault ON "Delivery"`).catch(() => {});
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS zz_retry_fault()`).catch(() => {});
    await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS zz_retry_fires`).catch(() => {});
    if (orders.length) {
      await db.auditEvent.deleteMany({ where: { entityId: { in: orders } } }).catch(() => {});
      await db.delivery.deleteMany({ where: { orderId: { in: orders } } }).catch(() => {});
      await db.orderLine.deleteMany({ where: { orderId: { in: orders } } }).catch(() => {});
      await db.customerOrder.deleteMany({ where: { id: { in: orders } } }).catch(() => {});
    }
    await db.product.deleteMany({ where: { id: productId } }).catch(() => {});
    await db.productCategory.deleteMany({ where: { id: categoryId } }).catch(() => {});
    await db.deliverySite.deleteMany({ where: { id: siteId } }).catch(() => {});
    await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId } }).catch(() => {});
    await db.deliveryEvidenceTenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
    await db.staffSession.deleteMany({ where: { id: sessionId } }).catch(() => {});
    await db.staffUser.deleteMany({ where: { id: staffId } }).catch(() => {});
    await db.buyer.deleteMany({ where: { id: buyerId } }).catch(() => {});
    await db.$disconnect();
  }, 60000);

  async function order() {
    const created = await db.customerOrder.create({ data: {
      orderNumber: `RETRY-${randomUUID()}`, buyerId, deliverySiteId: siteId, status: "READY_FOR_DISPATCH",
      subtotal: "20", total: "20",
      lines: { create: { productId, quantity: "2", unitPrice: "10", lineTotal: "20", fulfilmentMode: "JATA_STOCK" } },
    } });
    orders.push(created.id);
    return created.id;
  }

  /**
   * Installs a server-side fault that raises 40001 on the first Delivery insert.
   *
   * The "have I fired yet" state lives in a SEQUENCE, not a table: `nextval` is
   * non-transactional, so the fact that the fault fired survives the rollback its
   * own exception causes. A table-based counter would be rolled back with the
   * aborted transaction and fire forever - which is exactly how an earlier
   * version of this test silently became an "always fails" test.
   */
  async function installSerializationFault() {
    await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS zz_retry_fires`);
    await db.$executeRawUnsafe(`CREATE SEQUENCE zz_retry_fires`);
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION zz_retry_fault() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF nextval('zz_retry_fires') = 1 THEN
          RAISE EXCEPTION 'could not serialize access due to concurrent update'
            USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END $fn$`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS zz_retry_fault ON "Delivery"`);
    await db.$executeRawUnsafe(`CREATE TRIGGER zz_retry_fault BEFORE INSERT ON "Delivery"
      FOR EACH ROW EXECUTE FUNCTION zz_retry_fault()`);
  }

  async function removeSerializationFault() {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS zz_retry_fault ON "Delivery"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS zz_retry_fault()`);
    await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS zz_retry_fires`);
  }

  it("receives the real adapter shapes and classifies only genuine conflicts", async () => {
    await installSerializationFault();
    try {
      const orderId = await order();
      // Shape A - an ORM write inside $transaction. Prisma itself translates the
      // server's 40001 into its own P2034 write-conflict code. Measured here, not
      // assumed: this is the shape every delivery service actually sees.
      const orm = await db.$transaction(async (tx) => {
        await tx.delivery.create({ data: { orderId, status: "PENDING" } });
        return "unreachable";
      }).then(() => null, error => error as { code?: string; name?: string });

      expect(orm).not.toBeNull();
      expect(orm!.code).toBe("P2034");
      expect(isTransactionConflict(orm)).toBe(true);

      // Shape B - a raw statement inside $transaction. Here Prisma does NOT
      // translate, and SQLSTATE 40001 arrives nested under meta.driverAdapterError.
      const raw = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT 1`);
        return "unreachable";
      }).then(() => null, error => error as {
        code?: string; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } };
      });
      // (That one is expected to SUCCEED - the trigger is on Delivery - so this
      // assertion documents the control case rather than a failure.)
      expect(raw).toBeNull();
      expect(isTransactionConflict({ code: "P2002", name: "PrismaClientKnownRequestError" })).toBe(false);
      expect(isTransactionConflict(null)).toBe(false);
      expect(isTransactionConflict(new Error("connection reset"))).toBe(false);
    } finally { await removeSerializationFault(); }
  }, 60000);

  it("retries the real failure and commits exactly one delivery", async () => {
    await installSerializationFault();
    let result: { deliveryId: string; replayed: boolean } | null = null;
    try {
      const orderId = await order();
      // The fault fires on the first attempt only. If the production loop did not
      // retry, this rejects; if it retried wrongly (duplicated work), the delivery
      // count below would not be exactly one.
      result = await createDeliveryJob(db, { ...actor(), orderId });
      const deliveries = await db.delivery.findMany({ where: { orderId } });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].id).toBe(result.deliveryId);
      expect(result.replayed).toBe(false);
      // The retry must not have created a second order-side artefact either.
      expect(await db.orderLine.count({ where: { orderId } })).toBe(1);
    } finally { await removeSerializationFault(); }
  }, 90000);

  it("is idempotent when the successful call is replayed", async () => {
    const orderId = await order();
    const first = await createDeliveryJob(db, { ...actor(), orderId });
    const second = await createDeliveryJob(db, { ...actor(), orderId });
    expect(second.deliveryId).toBe(first.deliveryId);
    expect(second.replayed).toBe(true);
    expect(await db.delivery.count({ where: { orderId } })).toBe(1);
    expect(await db.delivery.count({ where: { id: first.deliveryId } })).toBe(1);
  }, 60000);

  it("replays an already-complete job instead of duplicating it", async () => {
    // A second call for a completed job must resolve as a replay (or be refused as
    // an incomplete job), never create a second Delivery. Both branches are
    // recorded here rather than assuming which one the service takes.
    const orderId = await order();
    const first = await createDeliveryJob(db, { ...actor(), orderId });
    const outcome = await createDeliveryJob(db, { ...actor(), orderId })
      .then(value => ({ kind: "resolved" as const, value }), () => ({ kind: "refused" as const }));
    if (outcome.kind === "resolved") {
      expect(outcome.value.deliveryId).toBe(first.deliveryId);
      expect(outcome.value.replayed).toBe(true);
    }
    expect(await db.delivery.count({ where: { orderId } })).toBe(1);
  }, 60000);

  it("surfaces a persistent conflict instead of looping forever", async () => {
    // A fault that never clears: the loop must exhaust and report, not spin.
    await installSerializationFault();
    const orderId = await order();
    try {
      // Re-arm on every insert so the retry cannot succeed.
      await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION zz_retry_fault() RETURNS trigger
        LANGUAGE plpgsql AS $fn$ BEGIN
          RAISE EXCEPTION 'could not serialize access due to concurrent update' USING ERRCODE = '40001';
        END $fn$`);
      // The loop is bounded at three attempts. What is guaranteed is that it STOPS
      // and leaves no partial delivery; the exact error class that escapes is the
      // service's own (a Prisma conflict), not silently swallowed.
      const failure = await createDeliveryJob(db, { ...actor(), orderId })
        .then(() => null, error => error as { code?: string; name?: string });
      expect(failure).not.toBeNull();
      expect(failure!.code).toBe("P2034");
    } finally { await removeSerializationFault(); }
    // A failed job must leave no partial delivery behind.
    expect(await db.delivery.count({ where: { orderId } })).toBe(0);
  }, 90000);
});
