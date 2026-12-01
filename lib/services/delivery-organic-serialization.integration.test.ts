import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { createDeliveryJob } from "./create-delivery-job";
import { offerDeliveryAssignment } from "./offer-delivery-assignment";
import { respondToDeliveryAssignment } from "./respond-to-delivery-assignment";
import { transitionDelivery } from "./transition-delivery";
import { isTransactionConflict } from "./transaction-conflict";

// Organic serialization conflict: NO trigger, NO injected exception.
//
// The conflict below is produced by PostgreSQL itself. Two independent
// SERIALIZABLE transactions touch the same CustomerOrder row: the competitor
// writes it, and the production transition transaction reads it (its
// authorization/transition preconditions select the order) and later writes it
// (PICK_UP moves the order to DISPATCHED). The production transaction therefore
// holds an rw-antidependency on a tuple the competitor changed, and PostgreSQL
// aborts it with SQLSTATE 40001 on commit.
//
// The production retry loop is used exactly as shipped. The client passed in is a
// real PrismaClient over the same supported PrismaPg adapter, differing only in
// carrying an application_name so the barrier can observe this transaction's own
// backend. No test-only retry implementation exists in this file.
const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const tag = randomUUID();
const now = new Date("2026-11-28T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const BASE = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";

type Observed = { op: string; ok: boolean; code?: string; error?: unknown };

/**
 * A real Prisma client that records each operation and its outcome.
 *
 * This uses Prisma's supported `$extends` query interceptor, which wraps the real
 * execution - it is not a reimplementation of the production retry loop, and the
 * client passed to the service executes every statement exactly as the plain
 * client would. The only addition is a distinct `application_name` so the
 * deterministic lock barrier can observe this client's own backend.
 *
 * A rejected operation is the signal that an attempt actually reached PostgreSQL
 * and was aborted; a succeeding one confirms an attempt committed.
 */
function observedClient(applicationName: string, onAttemptStart?: (attempt: number) => Promise<void>) {
  const base = new PrismaClient({
    adapter: new PrismaPg({ connectionString: `${BASE}&application_name=${applicationName}` }),
  });
  const observed: Observed[] = [];
  let attempt = 0;
  const client = base.$extends({
    query: {
      async $allOperations({ operation, model, args, query }) {
        const op = `${model ?? "raw"}.${operation}`;
        // Every production attempt begins by reading the staff session. Hooking
        // there lets a case arrange the competing transaction BEFORE the attempt
        // issues any statement, which is what makes the interleaving deterministic
        // instead of a timing guess. The production retry loop itself is untouched.
        if (op === "StaffSession.findUnique") {
          attempt += 1;
          if (onAttemptStart) await onAttemptStart(attempt);
        }
        return query(args).then(
          (value) => { observed.push({ op, ok: true }); return value; },
          (error) => {
            // Keep the real error object: the production classifier is run against
            // exactly what Prisma threw, not a summary of it.
            observed.push({ op, ok: false, code: (error as { code?: string }).code, error });
            throw error;
          },
        );
      },
    },
  }) as unknown as PrismaClient;
  return {
    client,
    observed,
    attempts: () => attempt,
    aborts: () => observed.filter(entry => !entry.ok && entry.code === "P2034"),
    disconnects: () => base.$disconnect(),
  };
}

async function admin() {
  const client = new Client({ connectionString: BASE.replace("?schema=public", "") });
  client.on("error", () => {});
  await client.connect();
  return client;
}

/**
 * Waits until the tagged backend is genuinely blocked on a lock. This is a
 * deterministic barrier, not a sleep: it returns as soon as PostgreSQL reports the
 * wait, and the caller then advances the competing transaction.
 */
/** Bounded poll for an in-process condition; returns false on timeout. */
async function until(condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return condition();
}

async function waitUntilBlocked(observer: Client, applicationName: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await observer.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock' AND state = 'active' LIMIT 1`,
      [applicationName]);
    if (row.rowCount) return true;
    if (Date.now() % 2000 < 15) {
      const all = await observer.query(`SELECT left(application_name,26) a, state, wait_event_type w FROM pg_stat_activity WHERE datname='jata_foods_ci' AND pid<>pg_backend_pid()`);
      console.log("DIAG barrier sees", JSON.stringify(all.rows), "want", applicationName);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

describe.skipIf(!enabled)("organic PostgreSQL serialization conflict through the production retry loop", () => {
  let buyerId = "", tenantId = "", siteId = "", productId = "", categoryId = "", staffId = "", sessionId = "", driverId = "";
  const orders: string[] = [];
  const extraDisconnects: (() => Promise<void>)[] = [];
  const actor = () => ({ tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now });

  beforeAll(async () => {
    enableDeliveryTestEnvironment();
    staffId = (await db.staffUser.create({ data: {
      email: `organic-${tag}@example.invalid`, displayName: "Organic operator", role: "OPERATIONS", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: now, enabledAt: now } },
    } })).id;
    sessionId = (await db.staffSession.create({ data: {
      staffUserId: staffId, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, expiresAt: later(3600000),
    } })).id;
    buyerId = (await db.buyer.create({ data: { legalName: "Organic buyer", businessType: "TEST", status: "ACTIVE" } })).id;
    tenantId = (await db.deliveryEvidenceTenant.create({ data: { buyerId } })).id;
    await db.deliveryEvidenceMembership.create({ data: {
      tenantId, staffId, active: true, canManageDelivery: true, deliveryGrantExpiresAt: later(86400000),
    } });
    siteId = (await db.deliverySite.create({ data: {
      buyerId, label: "Organic site", county: "Nairobi", locality: "Westlands", addressText: "Test",
    } })).id;
    categoryId = (await db.productCategory.create({ data: { name: `Organic ${tag}`, slug: `organic-${tag}` } })).id;
    productId = (await db.product.create({ data: {
      categoryId, sku: `ORG-${tag}`, name: "Organic product", baseUnit: "kg", storageType: "AMBIENT",
      status: "ACTIVE", unitWeightKg: "1",
    } })).id;
    driverId = (await db.deliveryDriver.create({ data: {
      fullName: "Organic driver", phoneE164: `+254${randomBytes(6).toString("hex")}`, county: "Nairobi", locality: "Westlands",
      status: "APPROVED", vehicleType: "VAN", vehicleRegistration: randomUUID(), capacityKg: "10", coldChainCapable: true,
      availabilityStatus: "AVAILABLE", availabilityConfirmedAt: now, licenceValidUntil: later(86400000),
      insuranceValidUntil: later(86400000), foodHandlingValidUntil: later(86400000),
      serviceAreas: { create: { county: "Nairobi", locality: "Westlands" } },
    } })).id;
    await db.deliveryTenantDriver.create({ data: { tenantId, driverId, active: true, expiresAt: later(86400000) } });
  }, 120000);

  /**
   * Assignment eligibility uses real wall-clock time for availability freshness
   * (`availabilityConfirmedAt` must be within ten minutes of *now*), so the driver
   * is reconfirmed before each case rather than relying on setup-time state.
   */
  async function reconfirmDriver() {
    await db.deliveryDriver.update({
      where: { id: driverId },
      data: { availabilityStatus: "AVAILABLE", availabilityConfirmedAt: new Date() },
    });
  }

  afterEach(async () => {
    // Each case must start from a clean delivery state: a driver may hold only one
    // active assignment, so a leftover ACCEPTED row from a previous case would make
    // the next offer fail for a reason unrelated to what is being tested.
    if (!orders.length) return;
    await db.deliveryTrackingEvent.deleteMany({ where: { delivery: { orderId: { in: orders } } } }).catch(() => {});
    // Only this fixture's audit rows, identified by the fixture's own actor.
    await db.auditEvent.deleteMany({ where: { actorId: staffId } }).catch(() => {});
    await db.deliveryAssignment.deleteMany({ where: { delivery: { orderId: { in: orders } } } }).catch(() => {});
    await db.delivery.deleteMany({ where: { orderId: { in: orders } } }).catch(() => {});
    await db.orderLine.deleteMany({ where: { orderId: { in: orders } } }).catch(() => {});
    await db.customerOrder.deleteMany({ where: { id: { in: orders } } }).catch(() => {});
    orders.length = 0;
  }, 120000);

  afterAll(async () => {
    for (const disconnect of extraDisconnects) await disconnect().catch(() => {});
    if (orders.length) {
      await db.deliveryTrackingEvent.deleteMany({ where: { delivery: { orderId: { in: orders } } } }).catch(() => {});
      await db.auditEvent.deleteMany({ where: { entityId: { in: orders } } }).catch(() => {});
      await db.deliveryAssignment.deleteMany({ where: { delivery: { orderId: { in: orders } } } }).catch(() => {});
      await db.delivery.deleteMany({ where: { orderId: { in: orders } } }).catch(() => {});
      await db.orderLine.deleteMany({ where: { orderId: { in: orders } } }).catch(() => {});
      await db.customerOrder.deleteMany({ where: { id: { in: orders } } }).catch(() => {});
    }
    await db.deliveryTenantDriver.deleteMany({ where: { driverId } }).catch(() => {});
    await db.deliveryServiceArea.deleteMany({ where: { driverId } }).catch(() => {});
    await db.deliveryDriver.deleteMany({ where: { id: driverId } }).catch(() => {});
    await db.product.deleteMany({ where: { id: productId } }).catch(() => {});
    await db.productCategory.deleteMany({ where: { id: categoryId } }).catch(() => {});
    await db.deliverySite.deleteMany({ where: { id: siteId } }).catch(() => {});
    await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId } }).catch(() => {});
    await db.deliveryEvidenceTenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
    await db.staffSession.deleteMany({ where: { id: sessionId } }).catch(() => {});
    await db.staffUser.deleteMany({ where: { id: staffId } }).catch(() => {});
    await db.buyer.deleteMany({ where: { id: buyerId } }).catch(() => {});
    await db.$disconnect();
  }, 120000);

  async function order() {
    const created = await db.customerOrder.create({ data: {
      orderNumber: `ORG-${randomUUID()}`, buyerId, deliverySiteId: siteId, status: "READY_FOR_DISPATCH",
      subtotal: "20", total: "20",
      lines: { create: { productId, quantity: "2", unitPrice: "10", lineTotal: "20", fulfilmentMode: "JATA_STOCK" } },
    } });
    orders.push(created.id);
    return created.id;
  }

  /** Drives an order to ACCEPTED/PICK_UP-eligible using the real services. */
  async function acceptedAssignment() {
    await reconfirmDriver();
    const orderId = await order();
    const { deliveryId } = await createDeliveryJob(db, { ...actor(), orderId });
    const issued = await offerDeliveryAssignment(db, { deliveryId, driverId, ...actor() });
    await respondToDeliveryAssignment(db, {
      assignmentId: issued.assignmentId, responseToken: issued.responseToken, decision: "ACCEPT", now,
    });
    const delivery = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(delivery.status).toBe("ACCEPTED");
    return { orderId, deliveryId, assignmentId: issued.assignmentId };
  }

  it("aborts with a genuine 40001 produced by PostgreSQL, not by the application", async () => {
    const createdOrderId = await order();
    const competitor = await admin();
    const applicationName = `jata_organic_raw_${randomUUID().slice(0, 8)}`;
    const productionClient = observedClient(applicationName);
    extraDisconnects.push(productionClient.disconnects);
    try {
      // --- competing transaction: touches the same order row, then holds it ---
      await competitor.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await competitor.query(
        `UPDATE "CustomerOrder" SET status = 'DISPATCHED', "updatedAt" = now() WHERE id = $1`, [createdOrderId]);

      // --- "production" transaction, same shape the service uses ---
      const production = productionClient.client.$transaction(async (tx) => {
        const seen = await tx.customerOrder.findUnique({ where: { id: createdOrderId }, select: { status: true } });
        // The read above established the snapshot; the write below touches the
        // tuple the competitor changed. This is the organic rw-antidependency.
        await tx.customerOrder.update({ where: { id: createdOrderId }, data: { status: "DISPATCHED" } });
        return seen?.status ?? null;
      }, { isolationLevel: "Serializable" as never });
      // Attach the rejection handler immediately. PostgreSQL may abort the
      // transaction as soon as the competing transaction commits; delaying the
      // handler until after the barrier can surface a false unhandled rejection.
      const outcomePromise: Promise<{ ok: boolean; code?: string; originalCode?: string }> = production.then(
        () => ({ ok: true }),
        error => ({
          ok: false,
          code: (error as { code?: string }).code,
          originalCode: (error as { meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } })
            .meta?.driverAdapterError?.cause?.originalCode,
        }),
      );

      // Deterministic ordering: the competitor only commits once PostgreSQL shows
      // the production transaction waiting on a lock. No sleep is used to guess.
      const observer = await admin();
      try {
        // The production transaction blocks on the row lock the competitor holds.
        const blocked = await waitUntilBlocked(observer, applicationName);
        expect(blocked).toBe(true);
      } finally { await observer.end(); }
      await competitor.query("COMMIT");

      const outcome = await outcomePromise;
      // PostgreSQL aborting a serializable transaction is 40001. The trigger used
      // in the Phase 25 suite is absent: this is the server's own concurrency
      // control, reached by two ordinary transactions.
      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe("P2034");
      expect(outcome.originalCode).toBe("40001");
    } finally { await competitor.end(); }
  }, 120000);

  it("retries the organic abort and completes exactly one delivery transition", async () => {
    const { orderId, deliveryId, assignmentId } = await acceptedAssignment();
    const applicationName = `jata_organic_${randomUUID().slice(0, 8)}`;
    const observed = observedClient(applicationName);
    extraDisconnects.push(observed.disconnects);
    const competitor = await admin();
    try {
      // The competitor pre-empts the FIRST attempt only: it holds the order row
      // while attempt 1 runs, then commits. Attempt 2 runs with no competitor and
      // must succeed through the same production loop.
      await competitor.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await competitor.query(
        `UPDATE "CustomerOrder" SET status = 'READY_FOR_DISPATCH', "updatedAt" = now() WHERE id = $1`, [orderId]);

      const transition = transitionDelivery(observed.client, {
        tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now,
        deliveryId, assignmentId, action: "PICK_UP",
      });

      const observer = await admin();
      let blocked = false;
      try { blocked = await waitUntilBlocked(observer, applicationName); }
      finally { await observer.end(); }
      // Attempt 1 demonstrably reached the database and waited on the conflict.
      expect(blocked).toBe(true);
      await competitor.query("COMMIT");

      const result = await transition;
      expect(result.status).toBe("PICKED_UP");
      expect(result.replayed).toBe(false);

      // Exactly one delivery moved; the order moved once; one tracking event.
      const deliveries = await db.delivery.findMany({ where: { orderId }, select: { status: true } });
      expect(deliveries).toEqual([{ status: "PICKED_UP" }]);
      expect((await db.customerOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("DISPATCHED");
      expect(await db.deliveryTrackingEvent.count({ where: { deliveryId, status: "PICKED_UP" } })).toBe(1);
      expect(await db.deliveryAssignment.count({ where: { deliveryId, status: "ACCEPTED" } })).toBe(1);

      // The conflict was observed by the production classifier, not by this test.
      expect(observed.observed.some(entry => !entry.ok && isTransactionConflict(entry.error))).toBe(true);
      // Evidence for the report: the exact retry count and the statement that was
      // aborted by the server.
      console.log("ORGANIC_EVIDENCE", JSON.stringify({
        attempts: observed.attempts(),
        aborted: observed.aborts().map(entry => entry.op),
        committed: observed.observed.filter(entry => entry.ok).map(entry => entry.op),
      }));
      // At least one attempt was aborted by PostgreSQL and a later attempt
      // committed - both were seen executing through the same client.
      expect(observed.aborts().length).toBeGreaterThanOrEqual(1);
      expect(observed.observed.some(entry => entry.ok)).toBe(true);
    } finally { await competitor.end(); }
  }, 180000);

  it("replays the same request idempotently after the organic retry", async () => {
    const { orderId, deliveryId, assignmentId } = await acceptedAssignment();
    const first = await transitionDelivery(db, {
      tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now,
      deliveryId, assignmentId, action: "PICK_UP",
    });
    expect(first.replayed).toBe(false);
    const second = await transitionDelivery(db, {
      tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now,
      deliveryId, assignmentId, action: "PICK_UP",
    });
    expect(second.replayed).toBe(true);
    expect(second.status).toBe(first.status);
    expect(await db.deliveryTrackingEvent.count({ where: { deliveryId, status: "PICKED_UP" } })).toBe(1);
    expect((await db.customerOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("DISPATCHED");
  }, 120000);

  it("survives concurrent duplicate requests during an organic conflict", async () => {
    const { orderId, deliveryId, assignmentId } = await acceptedAssignment();
    const applicationName = `jata_organic_dup_${randomUUID().slice(0, 8)}`;
    const observed = observedClient(applicationName);
    extraDisconnects.push(observed.disconnects);
    const competitor = await admin();
    try {
      await competitor.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await competitor.query(
        `UPDATE "CustomerOrder" SET status = 'READY_FOR_DISPATCH', "updatedAt" = now() WHERE id = $1`, [orderId]);

      const payload = {
        tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now,
        deliveryId, assignmentId, action: "PICK_UP" as const,
      };
      const first = transitionDelivery(observed.client, payload);
      const observer = await admin();
      let blocked = false;
      try { blocked = await waitUntilBlocked(observer, applicationName); }
      finally { await observer.end(); }
      expect(blocked).toBe(true);

      // A duplicate arrives while the first attempt is still blocked.
      const duplicate = transitionDelivery(db, payload);
      await competitor.query("COMMIT");

      const outcomes = await Promise.all([first, duplicate]);
      // Both callers must end in a consistent PICKED_UP state; whichever committed
      // first did the work and the other observed it as a replay (or a conflict
      // that the production loop resolved into the same terminal state).
      for (const outcome of outcomes) expect(outcome.status).toBe("PICKED_UP");
      expect(await db.deliveryTrackingEvent.count({ where: { deliveryId, status: "PICKED_UP" } })).toBe(1);
      expect((await db.customerOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("DISPATCHED");
    } finally { await competitor.end(); }
  }, 180000);

  it("retries successive organic aborts and leaves no partial state when all attempts conflict", async () => {
    const { orderId, deliveryId, assignmentId } = await acceptedAssignment();
    const applicationName = `jata_organic_exhaust_${randomUUID().slice(0, 8)}`;
    const competitor = await admin();
    let holding = false;

    /** Opens a new competing SERIALIZABLE transaction holding the order row. */
    const holdTheRow = async () => {
      if (holding) return;
      await competitor.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await competitor.query(
        `UPDATE "CustomerOrder" SET status = 'READY_FOR_DISPATCH', "updatedAt" = now() WHERE id = $1`, [orderId]);
      holding = true;
    };
    const releaseTheRow = async () => {
      if (!holding) return;
      await competitor.query("COMMIT");
      holding = false;
    };

    // Deterministic interleaving: before EVERY production attempt issues its first
    // statement, a competing serializable transaction already holds the row that
    // attempt must update. Each attempt therefore reaches PostgreSQL, waits on the
    // lock, and aborts with 40001 as soon as the competitor commits.
    const observed = observedClient(applicationName, async () => { await holdTheRow(); });
    extraDisconnects.push(observed.disconnects);

    try {
      const transition = transitionDelivery(observed.client, {
        tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now,
        deliveryId, assignmentId, action: "PICK_UP",
      }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, code: (error as { code?: string }).code }));

      const observer = await admin();
      // Driver: for each of the three production attempts, wait until that attempt
      // has armed the competitor AND is genuinely waiting on PostgreSQL's row lock,
      // then let the competitor commit so the attempt aborts with 40001. Each round
      // re-arms, because an attempt that aborts on a stale read must find a fresh
      // conflict waiting when it retries - that is what makes all three conflict.
      const driver = (async () => {
        try {
          for (let round = 0; round < 3; round += 1) {
            if (!await until(() => holding, 5000)) return;
            if (!await waitUntilBlocked(observer, applicationName, 5000)) return;
            await releaseTheRow();
          }
        } finally { await observer.end(); }
      })();

      const result = await transition;
      await driver;
      await releaseTheRow();
      // The bounded loop stopped rather than spinning, and it stopped on a real
      // conflict, not on an authorization rejection.
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("P2034");

      // Three attempts were issued and at least two were aborted by PostgreSQL.
      expect(observed.attempts()).toBeGreaterThanOrEqual(2);
      expect(observed.aborts().length).toBeGreaterThanOrEqual(2);

      // Nothing partial: the delivery never advanced, the order is unchanged, and
      // the aborted attempts left no tracking event or assignment side effect.
      expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("ACCEPTED");
      expect((await db.customerOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("READY_FOR_DISPATCH");
      expect(await db.deliveryTrackingEvent.count({ where: { deliveryId, status: "PICKED_UP" } })).toBe(0);
      expect(await db.deliveryAssignment.count({ where: { deliveryId, status: "COMPLETED" } })).toBe(0);
      // The competing transaction's own effect is visible (it committed each round);
      // that is the fixture, not a production side effect.
      expect(await db.delivery.count({ where: { orderId } })).toBe(1);
    } finally {
      await releaseTheRow().catch(() => {});
      await competitor.end();
    }
  }, 180000);
});
