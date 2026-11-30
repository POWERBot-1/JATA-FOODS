import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { acceptBuyerInvitation } from "./buyer-memberships";

const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const buyerId = `invitation_buyer_${stamp}`;
const tenantId = `invitation_tenant_${stamp}`;
const principalIds = [`invitation_a_${stamp}`, `invitation_b_${stamp}`, `invitation_c_${stamp}`, `invitation_d_${stamp}`];
const now = new Date();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Delay only an actual transaction read. This forces the schedules under test
// while all reads, writes, constraints and commits still use PostgreSQL.
function gateReads(modelName: "buyerInvitation" | "buyerMembership", afterRead: () => Promise<void>): PrismaClient {
  return {
    $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(tx => run(new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== modelName) return Reflect.get(target, key, receiver);
          const delegate = target[modelName];
          return new Proxy(delegate, {
            get(model, method, modelReceiver) {
              const original = Reflect.get(model, method, modelReceiver);
              if (method !== "findUnique") return original;
              return async (...args: unknown[]) => {
                const result = await Reflect.apply(original, model, args);
                await afterRead();
                return result;
              };
            },
          });
        },
      }))),
  } as unknown as PrismaClient;
}

async function invitation() {
  const token = randomBytes(32).toString("base64url");
  const row = await db.buyerInvitation.create({ data: {
    tenantId, buyerId, tokenHash: createHash("sha256").update(token).digest("hex"),
    role: "BUYER_BUYER", capabilities: ["CATALOGUE_READ"],
    expiresAt: new Date(now.getTime() + 60 * 60_000),
  }, select: { id: true } });
  return { token, id: row.id };
}

describe.skipIf(!enabled)("PostgreSQL buyer invitation single-use boundary", () => {
  beforeAll(async () => {
    await db.buyer.create({ data: { id: buyerId, legalName: "Synthetic buyer", businessType: "TEST", status: "ACTIVE" } });
    await db.commerceTenant.create({ data: { id: tenantId, buyerId, status: "ACTIVE" } });
    for (const id of principalIds) {
      await db.commercePrincipal.create({ data: { id, kind: "CUSTOMER", status: "ACTIVE" } });
    }
  });

  afterAll(async () => {
    await db.buyerMembership.deleteMany({ where: { tenantId } });
    await db.buyerInvitation.deleteMany({ where: { tenantId } });
    await db.commerceTenant.deleteMany({ where: { id: tenantId } });
    await db.commercePrincipal.deleteMany({ where: { id: { in: principalIds } } });
    await db.buyer.deleteMany({ where: { id: buyerId } });
    await db.$disconnect();
  });

  it("grants at most one principal when two transactions read the same pending invitation", async () => {
    const invite = await invitation();
    const bothRead = deferred();
    let arrivals = 0;
    const gatedDb = gateReads("buyerInvitation", async () => {
      if (++arrivals === 2) bothRead.resolve();
      await bothRead.promise;
    });
    const results = await Promise.allSettled(principalIds.slice(0, 2).map(id => acceptBuyerInvitation(gatedDb, invite.token, id, now)));
    expect(arrivals).toBe(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await db.buyerMembership.count({ where: { tenantId, approvalRef: invite.id } })).toBe(1);
    expect(await db.buyerInvitation.findUnique({ where: { id: invite.id }, select: { status: true } }))
      .toEqual({ status: "ACCEPTED" });
    await expect(acceptBuyerInvitation(db, invite.token, principalIds[0], now)).rejects.toThrow();
  }, 15_000);

  it("does not create a membership or resurrect an invitation revoked after its initial read", async () => {
    const invite = await invitation();
    const read = deferred();
    const resume = deferred();
    const gatedDb = gateReads("buyerInvitation", async () => { read.resolve(); await resume.promise; });
    const result = acceptBuyerInvitation(gatedDb, invite.token, principalIds[2], now);
    const settled = Promise.allSettled([result]);
    try {
      await read.promise;
      await db.buyerInvitation.update({ where: { id: invite.id }, data: { status: "REVOKED", revokedAt: now } });
    } finally {
      resume.resolve();
    }
    expect((await settled)[0].status).toBe("rejected");
    expect(await db.buyerMembership.count({ where: { tenantId, approvalRef: invite.id } })).toBe(0);
    expect(await db.buyerInvitation.findUnique({ where: { id: invite.id }, select: { status: true } }))
      .toEqual({ status: "REVOKED" });
  }, 15_000);

  it("rolls the invitation claim back when a competing membership insert wins", async () => {
    const invite = await invitation();
    const read = deferred();
    const resume = deferred();
    const gatedDb = gateReads("buyerMembership", async () => { read.resolve(); await resume.promise; });
    const result = acceptBuyerInvitation(gatedDb, invite.token, principalIds[3], now);
    const settled = Promise.allSettled([result]);
    try {
      await read.promise;
      await db.buyerMembership.create({ data: {
        tenantId, buyerId, principalId: principalIds[3], status: "ACTIVE", role: "BUYER_BUYER",
        capabilities: ["CATALOGUE_READ"], approvedAt: now, approvalRef: "synthetic-competing-approval",
      } });
    } finally {
      resume.resolve();
    }
    expect((await settled)[0].status).toBe("rejected");
    expect(await db.buyerMembership.count({ where: { tenantId, approvalRef: invite.id } })).toBe(0);
    expect(await db.buyerInvitation.findUnique({ where: { id: invite.id }, select: { status: true, acceptedAt: true } }))
      .toEqual({ status: "PENDING", acceptedAt: null });
  }, 15_000);
});
