import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient, db as applicationDb } from "../db";
import { approveSyntheticBootstrap, requestSyntheticBootstrap, reviewSyntheticBootstrap, revokeSyntheticBootstrapRequest, revokeSyntheticReviewAuthority, SyntheticBootstrapRejectedError } from "./delivery-bootstrap-synthetic";
import { provisionDeliveryGrant, DeliveryGrantRejectedError } from "./provision-delivery-grant";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const now = new Date("2026-11-28T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const key = "synthetic-bootstrap-only-key-32-bytes-minimum";
const saved = { ...process.env };
const buyerIds: string[] = [], staffIds: string[] = [];
type Actor = { actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; now: Date };
async function actor(role: "OWNER" | "SECURITY" | "OPERATIONS"): Promise<Actor> {
  const user = await db.staffUser.create({ data: { email: `${randomUUID()}@example.invalid`, displayName: "Synthetic", role, status: "ACTIVE", mfaEnforced: true,
    mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", enabledAt: now, verifiedAt: now } } } });
  staffIds.push(user.id);
  const session = await db.staffSession.create({ data: { staffUserId: user.id, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, createdAt: now, expiresAt: later(86400000) } });
  return { actorStaffUserId: user.id, staffSessionId: session.id, mfaVerifiedAt: now, now };
}
async function fixture() {
  const buyer = await db.buyer.create({ data: { legalName: "Synthetic business", businessType: "TEST", status: "ACTIVE" } }); buyerIds.push(buyer.id);
  const security = await actor("SECURITY"), approver = await actor("OWNER"), delegator = await actor("OWNER"), replacement = await actor("OWNER"), operator = await actor("OPERATIONS");
  await db.deliveryBootstrapAuthority.createMany({ data: [
    { buyerId: buyer.id, staffId: security.actorStaffUserId, active: true, canReview: true, expiresAt: later(86400000) },
    { buyerId: buyer.id, staffId: approver.actorStaffUserId, active: true, canApprove: true, expiresAt: later(86400000) },
  ] });
  return { buyer, security, approver, delegator, replacement, operator };
}
function claims(buyerId: string, newDelegatorId: string) {
  return { version: 1, purpose: "INITIAL", buyerId, tenantId: null as string | null, oldDelegatorId: null as string | null,
    expectedOldVersion: null as number | null, newDelegatorId: newDelegatorId as string | null, grantExpiresAt: later(86400000).getTime() as number | null,
    representativeHash: "a".repeat(64), requesterPrincipalId: "synthetic-buyer-representative", requestEvidenceHash: "b".repeat(64), delegationEvidenceHash: "c".repeat(64),
    nonce: randomBytes(32).toString("base64url"), expiresAt: later(600000).getTime() };
}
function token(payload: object, secret = key) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${createHmac("sha256", secret).update(encoded).digest("base64url")}`;
}
async function complete(f: Awaited<ReturnType<typeof fixture>>) {
  const request = await requestSyntheticBootstrap(token(claims(f.buyer.id, f.delegator.actorStaffUserId)), now);
  await reviewSyntheticBootstrap(request.requestId, f.security);
  const result = await approveSyntheticBootstrap(request.requestId, f.approver);
  return { ...request, ...result };
}

describe.skipIf(!enabled)("synthetic two-party buyer bootstrap on disposable PostgreSQL", () => {
  beforeAll(() => { enableDeliveryTestEnvironment(); Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", DELIVERY_PROVIDER: "mock", ENABLE_DELIVERY_BOOTSTRAP_SYNTHETIC: "true", DELIVERY_BOOTSTRAP_SYNTHETIC_KEY: key }); });
  afterAll(async () => {
    const requests = await db.deliveryBootstrapRequest.findMany({ where: { buyerId: { in: buyerIds } }, select: { id: true } });
    const tenants = await db.deliveryEvidenceTenant.findMany({ where: { buyerId: { in: buyerIds } }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { OR: [ { entityType: "DeliveryBootstrapRequest", entityId: { in: requests.map((r) => r.id) } }, { entityType: "DeliveryGrant", actorId: { in: staffIds } }, { entityType: "DeliveryBootstrapAuthority", actorId: { in: staffIds } } ] } });
    await db.deliveryBootstrapRequest.deleteMany({ where: { buyerId: { in: buyerIds } } });
    await db.deliveryBootstrapAuthority.deleteMany({ where: { buyerId: { in: buyerIds } } });
    await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId: { in: tenants.map((t) => t.id) } } });
    await db.deliveryEvidenceTenant.deleteMany({ where: { id: { in: tenants.map((t) => t.id) } } });
    await db.buyer.deleteMany({ where: { id: { in: buyerIds } } });
    await db.staffUser.deleteMany({ where: { id: { in: staffIds } } });
    await db.$disconnect(); await applicationDb.$disconnect();
    for (const name of ["NODE_ENV", "JATA_FOODS_ENV", "DELIVERY_PROVIDER", "ENABLE_DELIVERY_BOOTSTRAP_SYNTHETIC", "DELIVERY_BOOTSTRAP_SYNTHETIC_KEY"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  });

  it("refuses access if the synthetic gate is disabled or production is selected", async () => {
    const f = await fixture(), c = claims(f.buyer.id, f.delegator.actorStaffUserId);
    process.env.ENABLE_DELIVERY_BOOTSTRAP_SYNTHETIC = "false";
    try { await expect(requestSyntheticBootstrap(token(c), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError); }
    finally { process.env.ENABLE_DELIVERY_BOOTSTRAP_SYNTHETIC = "true"; }
    Object.assign(process.env, { NODE_ENV: "production" });
    try { await expect(requestSyntheticBootstrap(token(c), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError); }
    finally { Object.assign(process.env, { NODE_ENV: "test" }); }
    expect(await db.deliveryBootstrapRequest.count({ where: { buyerId: f.buyer.id } })).toBe(0);
  });

  it("binds one synthetic buyer with independent scoped approvals and provisions only a limited delegator", async () => {
    const f = await fixture(), result = await complete(f);
    const membership = await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: { tenantId_staffId: { tenantId: result.tenantId, staffId: f.delegator.actorStaffUserId } } });
    expect(membership).toMatchObject({ active: true, canProvisionDelivery: true, provisionGrantVersion: 1, canManageDelivery: false, canSubmit: false, canReview: false });
    expect(membership.provisionExpiresAt).toEqual(later(86400000));
    expect(await provisionDeliveryGrant(db, { tenantId: result.tenantId, ...f.delegator, kind: "STAFF", subjectId: f.operator.actorStaffUserId,
      action: "SET", expectedVersion: null, expiresAt: later(3600000), reasonCode: "ONBOARDING" })).toEqual({ version: 1, active: true });
    const events = await db.auditEvent.findMany({ where: { entityType: "DeliveryBootstrapRequest", entityId: result.requestId } });
    expect(events.map((e) => e.action).sort()).toEqual(["SYNTHETIC_BOOTSTRAP_REQUESTED", "SYNTHETIC_BOOTSTRAP_REVIEWED", "SYNTHETIC_BOOTSTRAP_APPROVED", "SYNTHETIC_DELEGATOR_GRANTED"].sort());
    expect(events.find((e) => e.action === "SYNTHETIC_BOOTSTRAP_REVIEWED")?.actorId).toBe(f.security.actorStaffUserId);
    expect(events.find((e) => e.action === "SYNTHETIC_BOOTSTRAP_APPROVED")?.actorId).toBe(f.approver.actorStaffUserId);
    await expect(approveSyntheticBootstrap(result.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
  });

  it("rejects forged, expired, conflicting and duplicate challenges and serializes competing approvals", async () => {
    const f = await fixture(), c = claims(f.buyer.id, f.delegator.actorStaffUserId);
    await expect(requestSyntheticBootstrap(token(c, "wrong-synthetic-key"), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await expect(requestSyntheticBootstrap(token({ ...c, expiresAt: now.getTime() }), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await expect(requestSyntheticBootstrap(token({ ...c, delegationEvidenceHash: c.requestEvidenceHash }), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    const request = await requestSyntheticBootstrap(token(c), now);
    await expect(requestSyntheticBootstrap(token(c), now)).rejects.toThrow();
    await expect(requestSyntheticBootstrap(token(claims(f.buyer.id, f.delegator.actorStaffUserId)), now)).rejects.toThrow();
    await reviewSyntheticBootstrap(request.requestId, f.security);
    const outcomes = await Promise.allSettled([approveSyntheticBootstrap(request.requestId, f.approver), approveSyntheticBootstrap(request.requestId, f.approver)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await db.deliveryEvidenceTenant.count({ where: { buyerId: f.buyer.id } })).toBe(1);
    expect(await db.auditEvent.count({ where: { entityId: request.requestId, action: "SYNTHETIC_BOOTSTRAP_APPROVED" } })).toBe(1);
    await expect(requestSyntheticBootstrap(token(c), now)).rejects.toThrow();
  });

  it("enforces requester separation and invalidates old reviews after authority revocation and reactivation", async () => {
    const f = await fixture();
    const badReview = await requestSyntheticBootstrap(token({ ...claims(f.buyer.id, f.delegator.actorStaffUserId), requesterPrincipalId: f.security.actorStaffUserId }), now);
    await expect(reviewSyntheticBootstrap(badReview.requestId, f.security)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await revokeSyntheticBootstrapRequest(badReview.requestId, f.security);
    const badApproval = await requestSyntheticBootstrap(token({ ...claims(f.buyer.id, f.delegator.actorStaffUserId), requesterPrincipalId: f.approver.actorStaffUserId }), now);
    await reviewSyntheticBootstrap(badApproval.requestId, f.security);
    await expect(approveSyntheticBootstrap(badApproval.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await revokeSyntheticBootstrapRequest(badApproval.requestId, f.security);
    const request = await requestSyntheticBootstrap(token(claims(f.buyer.id, f.delegator.actorStaffUserId)), now);
    await reviewSyntheticBootstrap(request.requestId, f.security);
    await expect(revokeSyntheticReviewAuthority(f.buyer.id, f.security.actorStaffUserId, 0, f.security)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    expect(await revokeSyntheticReviewAuthority(f.buyer.id, f.security.actorStaffUserId, 0, f.approver)).toEqual({ revoked: true, version: 1 });
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    // Synthetic fixture only: a future authorized reactivation preserves the incremented version.
    await db.deliveryBootstrapAuthority.update({ where: { buyerId_staffId: { buyerId: f.buyer.id, staffId: f.security.actorStaffUserId } }, data: { active: true } });
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    expect(await db.deliveryEvidenceTenant.count({ where: { buyerId: f.buyer.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { actorId: f.approver.actorStaffUserId, entityType: "DeliveryBootstrapAuthority", action: "SYNTHETIC_REVIEW_AUTHORITY_REVOKED" } })).toBe(1);
  });

  it("serializes reviewer authority revocation against approval and denies later replays", async () => {
    const f = await fixture();
    const request = await requestSyntheticBootstrap(token(claims(f.buyer.id, f.delegator.actorStaffUserId)), now);
    await reviewSyntheticBootstrap(request.requestId, f.security);
    const results = await Promise.allSettled([
      approveSyntheticBootstrap(request.requestId, f.approver),
      revokeSyntheticReviewAuthority(f.buyer.id, f.security.actorStaffUserId, 0, f.approver),
    ]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    const approvalCount = await db.auditEvent.count({ where: { entityId: request.requestId, action: "SYNTHETIC_BOOTSTRAP_APPROVED" } });
    expect(approvalCount).toBe(results[0].status === "fulfilled" ? 1 : 0);
    expect(await db.deliveryEvidenceTenant.count({ where: { buyerId: f.buyer.id } })).toBe(approvalCount);
    if (results[1].status === "fulfilled") {
      await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    }
  });

  it("requires separate active scoped reviewers, fresh sessions and rollback on target revocation", async () => {
    const f = await fixture(), outsider = await fixture();
    const request = await requestSyntheticBootstrap(token(claims(f.buyer.id, f.delegator.actorStaffUserId)), now);
    await expect(reviewSyntheticBootstrap(request.requestId, outsider.security)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await expect(reviewSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await reviewSyntheticBootstrap(request.requestId, f.security);
    await expect(approveSyntheticBootstrap(request.requestId, f.delegator)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    const authority = { buyerId_staffId: { buyerId: f.buyer.id, staffId: f.security.actorStaffUserId } };
    await db.deliveryBootstrapAuthority.update({ where: authority, data: { active: false } });
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await db.deliveryBootstrapAuthority.update({ where: authority, data: { active: true } });
    await db.staffUser.update({ where: { id: f.delegator.actorStaffUserId }, data: { status: "SUSPENDED" } });
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    expect(await db.deliveryEvidenceTenant.count({ where: { buyerId: f.buyer.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { entityId: request.requestId, action: "SYNTHETIC_BOOTSTRAP_APPROVED" } })).toBe(0);
    await db.staffUser.update({ where: { id: f.delegator.actorStaffUserId }, data: { status: "ACTIVE" } });
    await db.staffSession.update({ where: { id: f.security.staffSessionId }, data: { revokedAt: now } });
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await db.staffSession.update({ where: { id: f.security.staffSessionId }, data: { revokedAt: null } });
    await expect(approveSyntheticBootstrap(request.requestId, { ...f.approver, now: later(6 * 60000) })).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    await revokeSyntheticBootstrapRequest(request.requestId, f.security);
    await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
  });

  it("rolls back buyer binding and grant when transactional audit fails, then recovers", async () => {
    if (process.env.DATABASE_URL !== "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public") throw new Error("Disposable CI database required");
    const f = await fixture();
    const request = await requestSyntheticBootstrap(token(claims(f.buyer.id, f.delegator.actorStaffUserId)), now);
    await reviewSyntheticBootstrap(request.requestId, f.security);
    if (!/^[A-Za-z0-9_-]+$/.test(request.requestId)) throw new Error("Invalid synthetic id");
    const suffix = randomBytes(8).toString("hex"), fn = `bootstrap_failure_${suffix}`, trigger = `bootstrap_failure_trigger_${suffix}`;
    try {
      // Trigger targets this synthetic request only and is installed on the fixed disposable CI DB.
      await db.$executeRawUnsafe(`CREATE FUNCTION "${fn}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${request.requestId}' AND NEW."action" = 'SYNTHETIC_DELEGATOR_GRANTED' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER "${trigger}" BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION "${fn}"()`);
      await expect(approveSyntheticBootstrap(request.requestId, f.approver)).rejects.toThrow();
      expect(await db.deliveryEvidenceTenant.count({ where: { buyerId: f.buyer.id } })).toBe(0);
      expect((await db.deliveryBootstrapRequest.findUniqueOrThrow({ where: { id: request.requestId } })).status).toBe("REVIEWED");
      expect(await db.auditEvent.count({ where: { entityId: request.requestId, action: { in: ["SYNTHETIC_BOOTSTRAP_APPROVED", "SYNTHETIC_DELEGATOR_GRANTED"] } } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigger}" ON "AuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${fn}"()`);
    }
    expect((await approveSyntheticBootstrap(request.requestId, f.approver)).tenantId).toBeTruthy();
    expect(await db.auditEvent.count({ where: { entityId: request.requestId, action: "SYNTHETIC_DELEGATOR_GRANTED" } })).toBe(1);
  });

  it("replaces and revokes delegation only after buyer-scoped two-party review and prevents stale recovery", async () => {
    const f = await fixture(), initial = await complete(f), other = await fixture();
    const replacement = { ...claims(f.buyer.id, f.replacement.actorStaffUserId), purpose: "REPLACE", tenantId: initial.tenantId,
      oldDelegatorId: f.delegator.actorStaffUserId, expectedOldVersion: 1 };
    await expect(requestSyntheticBootstrap(token({ ...replacement, buyerId: other.buyer.id }), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    const request = await requestSyntheticBootstrap(token(replacement), now);
    await reviewSyntheticBootstrap(request.requestId, f.security);
    await approveSyntheticBootstrap(request.requestId, f.approver);
    const oldKey = { tenantId_staffId: { tenantId: initial.tenantId, staffId: f.delegator.actorStaffUserId } };
    expect(await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: oldKey })).toMatchObject({ canProvisionDelivery: false, provisionExpiresAt: null, provisionGrantVersion: 2 });
    await expect(provisionDeliveryGrant(db, { tenantId: initial.tenantId, ...f.delegator, kind: "STAFF", subjectId: f.operator.actorStaffUserId,
      action: "SET", expectedVersion: null, expiresAt: later(3600000), reasonCode: "ONBOARDING" })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
    await expect(requestSyntheticBootstrap(token({ ...replacement, nonce: randomBytes(32).toString("base64url") }), now)).rejects.toBeInstanceOf(SyntheticBootstrapRejectedError);
    const revoke = { ...claims(f.buyer.id, f.replacement.actorStaffUserId), purpose: "REVOKE", tenantId: initial.tenantId,
      oldDelegatorId: f.replacement.actorStaffUserId, expectedOldVersion: 1, newDelegatorId: null, grantExpiresAt: null };
    const revocation = await requestSyntheticBootstrap(token(revoke), now);
    await reviewSyntheticBootstrap(revocation.requestId, f.security);
    await approveSyntheticBootstrap(revocation.requestId, f.approver);
    const current = await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: { tenantId_staffId: { tenantId: initial.tenantId, staffId: f.replacement.actorStaffUserId } } });
    expect(current).toMatchObject({ canProvisionDelivery: false, provisionGrantVersion: 2 });
    expect(await db.auditEvent.count({ where: { entityId: revocation.requestId, action: "SYNTHETIC_DELEGATOR_REVOKED" } })).toBe(1);
  });
});
