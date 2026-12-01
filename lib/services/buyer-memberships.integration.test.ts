import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { acceptBuyerInvitation, createBuyerInvitation, loadBuyerAuthorizationContext } from "./buyer-memberships";

const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const buyerId = `invitation_buyer_${stamp}`;
const tenantId = `invitation_tenant_${stamp}`;
const principalIds = [`invitation_a_${stamp}`, `invitation_b_${stamp}`, `invitation_c_${stamp}`, `invitation_d_${stamp}`, `invitation_manager_${stamp}`];
const sessionTokens = principalIds.map(() => randomBytes(32).toString("base64url"));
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
    for (const [index, id] of principalIds.entries()) {
      await db.commercePrincipal.create({ data: { id, kind: "CUSTOMER", status: "ACTIVE" } });
      await db.commerceSession.create({ data: { principalId: id, tokenHash: createHash("sha256").update(sessionTokens[index]).digest("hex"),
        assurance: "PASSWORDLESS_VERIFIED", authenticatedAt: new Date(now.getTime() - 1000),
        expiresAt: new Date(now.getTime() + 60 * 60_000) } });
    }
  });

  afterAll(async () => {
    const memberships = await db.buyerMembership.findMany({ where: { tenantId }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "BuyerMembership", entityId: { in: memberships.map(row => row.id) } } });
    await db.buyerMembership.deleteMany({ where: { tenantId } });
    const invitations = await db.buyerInvitation.findMany({ where: { tenantId }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { entityType: "BuyerInvitation", entityId: { in: invitations.map(row => row.id) } } });
    await db.buyerInvitation.deleteMany({ where: { tenantId } });
    await db.commerceTenant.deleteMany({ where: { id: tenantId } });
    await db.commerceSession.deleteMany({ where: { principalId: { in: principalIds } } });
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
    const results = await Promise.allSettled(sessionTokens.slice(0, 2).map(token => acceptBuyerInvitation(gatedDb, invite.token, token)));
    expect(arrivals).toBeGreaterThanOrEqual(2);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await db.buyerMembership.count({ where: { tenantId, approvalRef: invite.id } })).toBe(1);
    expect(await db.buyerInvitation.findUnique({ where: { id: invite.id }, select: { status: true } }))
      .toEqual({ status: "ACCEPTED" });
    await expect(acceptBuyerInvitation(db, invite.token, sessionTokens[0])).rejects.toThrow();
  }, 15_000);

  it("does not create a membership or resurrect an invitation revoked after its initial read", async () => {
    const invite = await invitation();
    const read = deferred();
    const resume = deferred();
    const gatedDb = gateReads("buyerInvitation", async () => { read.resolve(); await resume.promise; });
    const result = acceptBuyerInvitation(gatedDb, invite.token, sessionTokens[2]);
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
    const result = acceptBuyerInvitation(gatedDb, invite.token, sessionTokens[3]);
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
  it("revalidates the manager's bearer, capability and version, and forbids privilege delegation", async () => {
    const manager = await db.buyerMembership.create({ data: { tenantId, buyerId, principalId: principalIds[4],
      status: "ACTIVE", role: "BUYER_ADMIN", capabilities: ["BUYER_MEMBER_MANAGE", "CATALOGUE_READ"],
      approvedAt: new Date(), approvalRef: "synthetic-manager" } });
    const context = await loadBuyerAuthorizationContext(db, sessionTokens[4], tenantId);
    if (!context) throw new Error("Missing manager context");
    const authorization = { sessionToken: sessionTokens[4], context };
    const request = { tenantId, role: "BUYER_BUYER" as const, capabilities: ["CATALOGUE_READ" as const] };
    await expect(createBuyerInvitation(db, authorization, request)).resolves.toMatchObject({ token: expect.any(String) });
    await expect(createBuyerInvitation(db, authorization, { ...request, capabilities: ["ORDER_SUBMIT"] })).rejects.toThrow();
    await expect(createBuyerInvitation(db, { ...authorization, sessionToken: "X".repeat(43) }, request)).rejects.toThrow();
    await db.buyerMembership.update({ where: { id: manager.id }, data: { status: "REVOKED", revokedAt: new Date(), version: { increment: 1 } } });
    await expect(createBuyerInvitation(db, authorization, request)).rejects.toThrow();
    expect(await db.auditEvent.count({ where: { action: "BUYER_INVITATION_CREATED", entityType: "BuyerInvitation" } })).toBeGreaterThanOrEqual(1);
  });

});
