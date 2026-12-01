import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { hashSessionToken } from "./staff-sessions";
import { recordStockDecrease } from "./stock-adjustments";
import { StaffAuthorizationRejectedError, type StaffAuthorization } from "./staff-authorization-transaction";

const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const id = (kind: string) => `stock_decrease_${kind}_${stamp}`;
const categoryId = id("category"), productId = id("product"), locationId = id("location");
const lotKinds = ["replay", "milli", "exhausted", "conflict", "other", "same", "crossA", "crossB", "capacity",
  "rollbackAudit", "rollbackResponse", "tamperMovement", "tamperAudit", "tamperResponse", "tamperExpiry", "missingMovement", "missingAudit", "revocation", "clock", "invalid"] as const;
const lots = Object.fromEntries(lotKinds.map(kind => [kind, id(`lot_${kind}`)])) as Record<typeof lotKinds[number], string>;
const keyKinds = ["replay", "later", "milli", "exhausted", "conflict", "same", "cross", "capacityA", "capacityB",
  "rollbackAudit", "rollbackResponse", "tamperMovement", "tamperAudit", "tamperResponse", "tamperExpiry", "missingMovement", "missingAudit", "revocation", "clock", "invalid"] as const;
const keys = Object.fromEntries(keyKinds.map(kind => [kind, `stockdecrease${stamp}${kind}`])) as Record<typeof keyKinds[number], string>;
const primaryId = id("staff_primary"), otherId = id("staff_other"), revokedId = id("staff_revoked");
const staffIds = [primaryId, otherId, revokedId];
const sessions = ["primary", "second", "other", "revoked"].map(kind => ({
  id: id(`session_${kind}`), token: randomBytes(32).toString("base64url"),
  staffUserId: kind === "other" ? otherId : kind === "revoked" ? revokedId : primaryId,
}));
const authorization = (index: number): StaffAuthorization => ({ sessionToken: sessions[index].token, sessionId: sessions[index].id,
  staffUserId: sessions[index].staffUserId, staffVersion: 0 });
const input = (lotId: string, idempotencyKey: string, quantityMilli = 1000, actor = authorization(0)) => ({
  lotId, idempotencyKey, quantityMilli, authorization: actor, reason: "Synthetic damage", evidenceReference: "synthetic-damage",
});
let verifiedDisposable = false;

async function verifyDisposable() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir,
      inet_server_port() AS port`;
  const expectedDir = process.env.GITHUB_ACTIONS === "true"
    ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" ||
      identity.dir !== expectedDir || identity.port !== 5432) {
    throw new Error("Stock decrease integration requires the verified disposable database");
  }
}

function failOn(delegateName: "auditEvent" | "idempotencyRecord", operation: "create" | "update") {
  return { $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
      if (key !== delegateName) return Reflect.get(target, key, receiver);
      return new Proxy(target[delegateName], { get(delegate, method, delegateReceiver) {
        if (method === operation) return () => { throw new Error(`synthetic ${delegateName}.${operation} failure`); };
        return Reflect.get(delegate, method, delegateReceiver);
      } });
    } })), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }) } as unknown as PrismaClient;
}

// Force both transactions to observe an absent key before either claims it.
// The timeout only prevents a failed test from leaving a transaction hanging.
function synchronizedClaims() {
  let reached = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const timer = setTimeout(release, 6_000);
  const wrapped = { $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
      if (key !== "idempotencyRecord") return Reflect.get(target, key, receiver);
      return new Proxy(target.idempotencyRecord, { get(delegate, method, delegateReceiver) {
        const original = Reflect.get(delegate, method, delegateReceiver);
        if (method !== "findUnique") return original;
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(original, delegate, args);
          if (!result) { reached++; if (reached === 2) release(); await gate; }
          return result;
        };
      } });
    } })), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }) } as unknown as PrismaClient;
  return { db: wrapped, reached: () => reached, close: () => { clearTimeout(timer); release(); } };
}

function expireFinalAuthorization() {
  let clocks = 0;
  return { $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
      const original = Reflect.get(target, key, receiver);
      if (key !== "$queryRaw") return original;
      return (...args: unknown[]) => {
        const sql = Array.isArray(args[0]) ? args[0].join("?") : "";
        if (sql.includes("SELECT clock_timestamp()") && ++clocks === 2) {
          return Promise.resolve([{ now: new Date(Date.now() + 7_200_000) }]);
        }
        return Reflect.apply(original, target, args);
      };
    } })), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }) } as unknown as PrismaClient;
}

async function assertNoWrite(lotId: string, key: string) {
  expect((await db.stockLot.findUniqueOrThrow({ where: { id: lotId } })).quantityAvailable.toString()).toBe("5");
  expect(await db.stockMovement.count({ where: { lotId, type: "ADJUSTMENT" } })).toBe(0);
  expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: lotId, action: "STOCK_QUANTITY_DECREASED" } })).toBe(0);
  expect(await db.idempotencyRecord.count({ where: { scope: "stock.decrease.v1", key } })).toBe(0);
}

describe.skipIf(!enabled)("PostgreSQL controlled stock decrease retries", () => {
  beforeAll(async () => {
    await verifyDisposable();
    verifiedDisposable = true;
    const past = new Date(Date.now() - 60_000), future = new Date(Date.now() + 3_600_000);
    for (const staffUserId of staffIds) {
      await db.staffUser.create({ data: { id: staffUserId, email: `${staffUserId}@example.invalid`, displayName: "Synthetic staff",
        role: "OWNER", status: "ACTIVE", commerceCapabilities: ["STOCK_ADJUST"],
        mfaCredential: { create: { encryptedSecret: "synthetic", encryptionKeyVersion: "fixture", enabledAt: past, verifiedAt: past } } } });
    }
    for (const session of sessions) {
      await db.staffSession.create({ data: { id: session.id, staffUserId: session.staffUserId, tokenHash: hashSessionToken(session.token),
        mfaVerifiedAt: new Date(Date.now() - 1000), expiresAt: future } });
    }
    await db.productCategory.create({ data: { id: categoryId, name: id("category_name"), slug: id("category_slug") } });
    await db.product.create({ data: { id: productId, categoryId, sku: productId, name: "Synthetic product",
      baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
    await db.inventoryLocation.create({ data: { id: locationId, name: "Synthetic location", locationType: "TEST", county: "TEST", isActive: true } });
    for (const lotId of Object.values(lots)) {
      await db.stockLot.create({ data: { id: lotId, productId, locationId, lotCode: lotId, stockOwnerType: "JATA",
        quantityReceived: "5", quantityAvailable: "5", quantityReserved: "0", status: "AVAILABLE" } });
    }
  });
  afterAll(async () => {
    if (!verifiedDisposable) { await db.$disconnect(); return; }
    try {
      await verifyDisposable();
      await db.idempotencyRecord.deleteMany({ where: { scope: "stock.decrease.v1", key: { in: Object.values(keys) } } });
      await db.auditEvent.deleteMany({ where: { entityType: "StockLot", entityId: { in: Object.values(lots) } } });
      await db.stockMovement.deleteMany({ where: { lotId: { in: Object.values(lots) } } });
      await db.stockLot.deleteMany({ where: { id: { in: Object.values(lots) } } });
      await db.inventoryLocation.deleteMany({ where: { id: locationId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.productCategory.deleteMany({ where: { id: categoryId } });
      await db.staffSession.deleteMany({ where: { id: { in: sessions.map(session => session.id) } } });
      await db.staffUser.deleteMany({ where: { id: { in: staffIds } } });
    } finally { await db.$disconnect(); }
  });

  it("does not apply the same authorized request twice and marks the historical balance on replay", async () => {
    const request = input(lots.replay, keys.replay);
    await expect(recordStockDecrease(db, request)).resolves.toEqual({ lotId: lots.replay, quantityRemainingMilli: 4000, replayed: false });
    await expect(recordStockDecrease(db, { ...request, reason: " Synthetic damage ", evidenceReference: " synthetic-damage ",
      authorization: authorization(1) })).resolves.toEqual({ lotId: lots.replay, quantityRemainingMilli: 4000, replayed: true });
    // Evidence references are not idempotency keys: a distinct intended action
    // can use the same evidence with a different key.
    await expect(recordStockDecrease(db, input(lots.replay, keys.later, 500))).resolves.toMatchObject({ quantityRemainingMilli: 3500, replayed: false });
    await expect(recordStockDecrease(db, request)).resolves.toEqual({ lotId: lots.replay, quantityRemainingMilli: 4000, replayed: true });
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lots.replay } })).quantityAvailable.toString()).toBe("3.5");
    expect(await db.stockMovement.count({ where: { lotId: lots.replay, type: "ADJUSTMENT" } })).toBe(2);
    expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: lots.replay, action: "STOCK_QUANTITY_DECREASED" } })).toBe(2);
    const claim = await db.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: "stock.decrease.v1", key: keys.replay } } });
    expect(claim.expiresAt).toBeNull();
  });

  it("preserves exact milli-unit quantities in the write, audit and replay", async () => {
    const request = input(lots.milli, keys.milli, 1);
    await expect(recordStockDecrease(db, request)).resolves.toEqual({ lotId: lots.milli, quantityRemainingMilli: 4999, replayed: false });
    await expect(recordStockDecrease(db, request)).resolves.toEqual({ lotId: lots.milli, quantityRemainingMilli: 4999, replayed: true });
    const movement = await db.stockMovement.findFirstOrThrow({ where: { lotId: lots.milli, type: "ADJUSTMENT" } });
    expect(movement.quantity.toString()).toBe("0.001");
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "StockLot", entityId: lots.milli, action: "STOCK_QUANTITY_DECREASED" } });
    expect(audit.metadata).toMatchObject({ quantityDecreaseMilli: 1, quantityRemainingMilli: 4999 });
  });

  it("replays a completed decrease even when the original action exhausted the lot", async () => {
    const request = input(lots.exhausted, keys.exhausted, 5000);
    await expect(recordStockDecrease(db, request)).resolves.toMatchObject({ quantityRemainingMilli: 0, replayed: false });
    await expect(recordStockDecrease(db, request)).resolves.toMatchObject({ quantityRemainingMilli: 0, replayed: true });
    expect(await db.stockMovement.count({ where: { lotId: lots.exhausted, type: "ADJUSTMENT" } })).toBe(1);
  });

  it("binds the key to the staff user, lot, amount, reason and evidence, and rechecks authorization", async () => {
    const request = input(lots.conflict, keys.conflict);
    await recordStockDecrease(db, request);
    for (const changed of [{ lotId: lots.other }, { quantityMilli: 2000 }, { reason: "Other reason" },
      { evidenceReference: "other-evidence" }, { authorization: authorization(2) }]) {
      await expect(recordStockDecrease(db, { ...request, ...changed })).rejects.toThrow("Idempotency key conflicts");
    }
    await expect(recordStockDecrease(db, { ...request, authorization: { ...request.authorization, sessionToken: "X".repeat(43) } }))
      .rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
    await db.staffUser.update({ where: { id: primaryId }, data: { commerceCapabilities: [] } });
    try {
      await expect(recordStockDecrease(db, request)).rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
    } finally {
      await db.staffUser.update({ where: { id: primaryId }, data: { commerceCapabilities: ["STOCK_ADJUST"] } });
    }
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lots.conflict } })).quantityAvailable.toString()).toBe("4");
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lots.other } })).quantityAvailable.toString()).toBe("5");
    expect(await db.stockMovement.count({ where: { lotId: { in: [lots.conflict, lots.other] }, type: "ADJUSTMENT" } })).toBe(1);
  });

  it("allows only one of two simultaneous same-key claims to write, then permits a retry", async () => {
    const gate = synchronizedClaims(), request = input(lots.same, keys.same);
    let results: PromiseSettledResult<Awaited<ReturnType<typeof recordStockDecrease>>>[];
    try { results = await Promise.allSettled([recordStockDecrease(gate.db, request), recordStockDecrease(gate.db, request)]); }
    finally { gate.close(); }
    expect(gate.reached()).toBe(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lots.same } })).quantityAvailable.toString()).toBe("4");
    expect(await db.stockMovement.count({ where: { lotId: lots.same, type: "ADJUSTMENT" } })).toBe(1);
    expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: lots.same, action: "STOCK_QUANTITY_DECREASED" } })).toBe(1);
    await expect(recordStockDecrease(db, request)).resolves.toMatchObject({ quantityRemainingMilli: 4000, replayed: true });
  }, 20_000);

  it("prevents the same key from claiming two different lots concurrently", async () => {
    const gate = synchronizedClaims();
    const requests = [input(lots.crossA, keys.cross, 1000), input(lots.crossB, keys.cross, 2000)];
    let results: PromiseSettledResult<Awaited<ReturnType<typeof recordStockDecrease>>>[];
    try { results = await Promise.allSettled(requests.map(request => recordStockDecrease(gate.db, request))); }
    finally { gate.close(); }
    expect(gate.reached()).toBe(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const winner = results.findIndex(result => result.status === "fulfilled"), loser = 1 - winner;
    const winnerLot = await db.stockLot.findUniqueOrThrow({ where: { id: requests[winner].lotId } });
    const loserLot = await db.stockLot.findUniqueOrThrow({ where: { id: requests[loser].lotId } });
    expect(winnerLot.quantityAvailable.toString()).toBe(winner === 0 ? "4" : "3");
    expect(loserLot.quantityAvailable.toString()).toBe("5");
    expect(await db.stockMovement.count({ where: { lotId: { in: [lots.crossA, lots.crossB] }, type: "ADJUSTMENT" } })).toBe(1);
    await expect(recordStockDecrease(db, requests[winner])).resolves.toMatchObject({ replayed: true });
    await expect(recordStockDecrease(db, requests[loser])).rejects.toThrow("Idempotency key conflicts");
  }, 20_000);

  it("does not over-decrease a lot when different keys compete for its remaining quantity", async () => {
    const requests = [input(lots.capacity, keys.capacityA, 4000), input(lots.capacity, keys.capacityB, 4000)];
    const results = await Promise.allSettled(requests.map(request => recordStockDecrease(db, request)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lots.capacity } })).quantityAvailable.toString()).toBe("1");
    expect(await db.stockMovement.count({ where: { lotId: lots.capacity, type: "ADJUSTMENT" } })).toBe(1);
    expect(await db.idempotencyRecord.count({ where: { scope: "stock.decrease.v1", key: { in: [keys.capacityA, keys.capacityB] } } })).toBe(1);
    const loser = results.findIndex(result => result.status === "rejected");
    await expect(recordStockDecrease(db, requests[loser])).rejects.toThrow();
  });

  it("rolls back the claim, balance, movement and audit if evidence or response persistence fails", async () => {
    for (const [lotId, key, delegate, method] of [
      [lots.rollbackAudit, keys.rollbackAudit, "auditEvent", "create"],
      [lots.rollbackResponse, keys.rollbackResponse, "idempotencyRecord", "update"],
    ] as const) {
      const request = input(lotId, key);
      await expect(recordStockDecrease(failOn(delegate, method), request)).rejects.toThrow("synthetic");
      await assertNoWrite(lotId, key);
      await expect(recordStockDecrease(db, request)).resolves.toMatchObject({ quantityRemainingMilli: 4000, replayed: false });
      await expect(recordStockDecrease(db, request)).resolves.toMatchObject({ quantityRemainingMilli: 4000, replayed: true });
    }
  });

  it("refuses replay if the stored response, movement or audit no longer matches", async () => {
    const cases = [
      { lot: lots.tamperMovement, key: keys.tamperMovement, tamper: async () => {
        const movement = await db.stockMovement.findFirstOrThrow({ where: { lotId: lots.tamperMovement, type: "ADJUSTMENT" } });
        await db.stockMovement.update({ where: { id: movement.id }, data: { reference: "altered" } });
      } },
      { lot: lots.tamperAudit, key: keys.tamperAudit, tamper: async () => {
        const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "StockLot", entityId: lots.tamperAudit, action: "STOCK_QUANTITY_DECREASED" } });
        await db.auditEvent.update({ where: { id: audit.id }, data: { metadata: { idempotencyRecordId: "altered" } } });
      } },
      { lot: lots.tamperResponse, key: keys.tamperResponse, tamper: async () => {
        await db.idempotencyRecord.update({ where: { scope_key: { scope: "stock.decrease.v1", key: keys.tamperResponse } },
          data: { response: Prisma.DbNull } });
      } },
      { lot: lots.tamperExpiry, key: keys.tamperExpiry, tamper: async () => {
        await db.idempotencyRecord.update({ where: { scope_key: { scope: "stock.decrease.v1", key: keys.tamperExpiry } },
          data: { expiresAt: new Date(Date.now() + 86_400_000) } });
      } },
      { lot: lots.missingMovement, key: keys.missingMovement, tamper: async () => {
        await db.stockMovement.deleteMany({ where: { lotId: lots.missingMovement, type: "ADJUSTMENT" } });
      } },
      { lot: lots.missingAudit, key: keys.missingAudit, missingAudit: true, tamper: async () => {
        await db.auditEvent.deleteMany({ where: { entityType: "StockLot", entityId: lots.missingAudit, action: "STOCK_QUANTITY_DECREASED" } });
      } },
    ];
    for (const item of cases) {
      const request = input(item.lot, item.key);
      await recordStockDecrease(db, request);
      await item.tamper(); // Deliberate out-of-band corruption of this synthetic fixture.
      await expect(recordStockDecrease(db, request)).rejects.toThrow();
      expect((await db.stockLot.findUniqueOrThrow({ where: { id: item.lot } })).quantityAvailable.toString()).toBe("4");
      expect(await db.auditEvent.count({ where: { entityType: "StockLot", entityId: item.lot, action: "STOCK_QUANTITY_DECREASED" } }))
        .toBe(item.missingAudit ? 0 : 1);
    }
  });

  it("rolls back a failed eligibility check and a final authorization-expiry check", async () => {
    await db.stockLot.update({ where: { id: lots.invalid }, data: { stockOwnerType: "UNCLASSIFIED" } });
    await expect(recordStockDecrease(db, input(lots.invalid, keys.invalid))).rejects.toThrow();
    await assertNoWrite(lots.invalid, keys.invalid);
    const request = input(lots.clock, keys.clock);
    await expect(recordStockDecrease(expireFinalAuthorization(), request)).rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
    await assertNoWrite(lots.clock, keys.clock);
    await expect(recordStockDecrease(db, request)).resolves.toMatchObject({ quantityRemainingMilli: 4000, replayed: false });
  });

  it("serializes staff capability revocation with the write and rejects later replays", async () => {
    let announce!: () => void, resume!: () => void, blocked = false;
    const reached = new Promise<void>(resolve => { announce = resolve; });
    const proceed = new Promise<void>(resolve => { resume = resolve; });
    const gated = { $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(tx => run(new Proxy(tx, { get(target, key, receiver) {
        if (key !== "stockLot") return Reflect.get(target, key, receiver);
        return new Proxy(target.stockLot, { get(delegate, method, delegateReceiver) {
          const original = Reflect.get(delegate, method, delegateReceiver);
          if (method !== "findUnique") return original;
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(original, delegate, args);
            if (!blocked) { blocked = true; announce(); await proceed; }
            return result;
          };
        } });
      } })), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }) } as unknown as PrismaClient;
    const request = input(lots.revocation, keys.revocation, 1000, authorization(3));
    const write = recordStockDecrease(gated, request);
    let publishPid!: (pid: number) => void;
    const pidReady = new Promise<number>(resolve => { publishPid = resolve; });
    let revoke: Promise<unknown> | undefined;
    let observationError: unknown;
    try {
      await Promise.race([reached, write.then(() => { throw new Error("Write completed before the lock barrier"); })]);
      revoke = db.$transaction(async tx => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        publishPid(pid);
        await tx.staffUser.update({ where: { id: revokedId }, data: { commerceCapabilities: [], commerceVersion: { increment: 1 } } });
      }, { timeout: 15_000 });
      const pid = await Promise.race([pidReady, revoke.then(() => { throw new Error("Revocation completed before the lock barrier"); })]);
      let waiting = false;
      for (let i = 0; i < 75 && !waiting; i++) {
        const [row] = await db.$queryRaw<Array<{ wait: string | null; blockers: number }>>`
          SELECT wait_event_type AS wait, cardinality(pg_blocking_pids(pid))::integer AS blockers FROM pg_stat_activity WHERE pid = ${pid}`;
        waiting = row?.wait === "Lock" && row.blockers > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
    } catch (error) { observationError = error; }
    finally { resume(); }
    const [writeResult, revokeResult] = await Promise.allSettled([write, revoke ?? Promise.resolve()]);
    if (observationError) throw observationError;
    expect(writeResult.status).toBe("fulfilled");
    expect(revokeResult.status).toBe("fulfilled");
    await expect(recordStockDecrease(db, request)).rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
    await expect(recordStockDecrease(db, { ...request, authorization: { ...request.authorization, staffVersion: 1 } }))
      .rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
    expect((await db.stockLot.findUniqueOrThrow({ where: { id: lots.revocation } })).quantityAvailable.toString()).toBe("4");
    expect(await db.stockMovement.count({ where: { lotId: lots.revocation, type: "ADJUSTMENT" } })).toBe(1);
  }, 20_000);
});
