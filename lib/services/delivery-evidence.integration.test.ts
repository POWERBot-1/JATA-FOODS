import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createDbClient, db as applicationDb } from "../db";
import { provisionDeliveryGrant, DeliveryGrantRejectedError } from "./provision-delivery-grant";
import { previewSyntheticDeliveryGrants } from "./delivery-grant-preview.test-support";
import { MockDeliveryEvidenceStore } from "./delivery-evidence-storage";
import { LocalTestDeliveryEvidenceStore } from "./delivery-evidence-local-test-storage";
import { checkDeliveryEvidenceAudit, DeliveryEvidenceRejectedError, readDeliveryEvidence, readDeliveryEvidenceBytes, revokeDeliveryEvidenceReference, submitDeliveryEvidence, transitionDeliveryEvidence } from "./delivery-evidence";

const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const db = createDbClient();
const store = new MockDeliveryEvidenceStore();
const tag = randomUUID();
const now = new Date("2026-11-28T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const saved = { ...process.env };
const staffIds: string[] = [], buyerIds: string[] = [], siteIds: string[] = [], tenantIds: string[] = [], orderIds: string[] = [], deliveryIds: string[] = [], driverIds: string[] = [];
type Actor = { actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date };
type Fixture = { tenantId: string; deliveryId: string; assignmentId: string; submitter: Actor; reviewer: Actor };
let a: Fixture, b: Fixture;

async function makeActor(): Promise<Actor> {
  const staff = await db.staffUser.create({ data: { email: `${randomUUID()}@example.invalid`, displayName: "Synthetic", role: "OPERATIONS", status: "ACTIVE", mfaEnforced: true,
    mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: now, enabledAt: now } } } });
  staffIds.push(staff.id);
  const session = await db.staffSession.create({ data: { staffUserId: staff.id, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, expiresAt: later(3 * 86400000) } });
  return { actorStaffUserId: staff.id, staffSessionId: session.id, mfaVerifiedAt: now };
}
async function fixture(): Promise<Fixture> {
  const buyer = await db.buyer.create({ data: { legalName: "Synthetic buyer", businessType: "TEST", status: "ACTIVE" } }); buyerIds.push(buyer.id);
  const site = await db.deliverySite.create({ data: { buyerId: buyer.id, label: "Test", county: "Nairobi", locality: "Test", addressText: "Synthetic" } }); siteIds.push(site.id);
  const tenant = await db.deliveryEvidenceTenant.create({ data: { buyerId: buyer.id } }); tenantIds.push(tenant.id);
  const submitter = await makeActor(), reviewer = await makeActor();
  await db.deliveryEvidenceMembership.createMany({ data: [
    { tenantId: tenant.id, staffId: submitter.actorStaffUserId, active: true, canSubmit: true, submitGrantExpiresAt: later(86400000) },
    { tenantId: tenant.id, staffId: reviewer.actorStaffUserId, active: true, canReview: true, reviewGrantExpiresAt: later(86400000) },
  ] });
  const order = await db.customerOrder.create({ data: { orderNumber: `EVID-${randomUUID()}`, buyerId: buyer.id, deliverySiteId: site.id, status: "DISPATCHED", subtotal: "1", total: "1" } }); orderIds.push(order.id);
  const driver = await db.deliveryDriver.create({ data: { fullName: "Synthetic driver", phoneE164: `+254${randomBytes(6).toString("hex")}`, county: "Nairobi", locality: "Test", status: "APPROVED", vehicleType: "VAN", vehicleRegistration: randomUUID(), capacityKg: "10", availabilityStatus: "BUSY" } }); driverIds.push(driver.id);
  const delivery = await db.delivery.create({ data: { orderId: order.id, status: "IN_TRANSIT", driverReference: driver.id } }); deliveryIds.push(delivery.id);
  const assignment = await db.deliveryAssignment.create({ data: { deliveryId: delivery.id, driverId: driver.id, status: "ACCEPTED", expiresAt: later(300000) } });
  return { tenantId: tenant.id, deliveryId: delivery.id, assignmentId: assignment.id, submitter, reviewer };
}
const context = (f: Fixture, actor: Actor) => ({ tenantId: f.tenantId, deliveryId: f.deliveryId, ...actor, now, correlationId: randomUUID() });
const submit = (f: Fixture, content: string) => submitDeliveryEvidence(db, store, { ...context(f, f.submitter), assignmentId: f.assignmentId, kind: "HANDOVER_STATEMENT", bytes: Buffer.from(content) });

describe.skipIf(!enabled)("sandbox evidence scoped PostgreSQL workflow", () => {
  beforeAll(async () => {
    enableDeliveryTestEnvironment();
    Object.assign(process.env, { ENABLE_DELIVERY_EVIDENCE_SANDBOX: "true", DELIVERY_PROVIDER: "mock", JATA_FOODS_ENV: "test" });
    a = await fixture(); b = await fixture();
  });
  afterAll(async () => {
    const evidence = await db.deliveryEvidence.findMany({ where: { tenantId: { in: tenantIds } }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { OR: [ { entityType: "DeliveryEvidence", entityId: { in: evidence.map((row) => row.id) } },
      { entityType: "DeliveryGrant", actorId: { in: staffIds } } ] } });
    await db.deliveryEvidenceDecision.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await db.deliveryEvidence.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await db.deliveryAssignment.deleteMany({ where: { deliveryId: { in: deliveryIds } } });
    await db.delivery.deleteMany({ where: { id: { in: deliveryIds } } });
    await db.customerOrder.deleteMany({ where: { id: { in: orderIds } } });
    await db.deliveryDriver.deleteMany({ where: { id: { in: driverIds } } });
    await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await db.deliveryEvidenceTenant.deleteMany({ where: { id: { in: tenantIds } } });
    await db.deliverySite.deleteMany({ where: { id: { in: siteIds } } });
    await db.buyer.deleteMany({ where: { id: { in: buyerIds } } });
    await db.staffUser.deleteMany({ where: { id: { in: staffIds } } });
    await db.$disconnect(); await applicationDb.$disconnect();
    for (const name of ["ENABLE_DELIVERY_EVIDENCE_SANDBOX", "DELIVERY_PROVIDER", "JATA_FOODS_ENV"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  });

  it("separates submission, review and object-integrity verification from delivery completion", async () => {
    const result = await submit(a, `bytes-${tag}`);
    const reader = { ...context(a, a.reviewer), reference: result.reference };
    expect((await readDeliveryEvidence(db, store, reader)).state).toBe("SUBMITTED");
    await db.deliveryEvidenceMembership.update({ where: { tenantId_staffId: { tenantId: a.tenantId, staffId: a.submitter.actorStaffUserId } }, data: { canReview: true, reviewGrantExpiresAt: later(86400000) } });
    await expect(transitionDeliveryEvidence(db, store, { ...context(a, a.submitter), reference: result.reference, action: "REVIEW" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(transitionDeliveryEvidence(db, store, { ...reader, action: "VERIFY_INTEGRITY" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    const absentAtReview = new MockDeliveryEvidenceStore();
    await expect(transitionDeliveryEvidence(db, absentAtReview, { ...reader, action: "REVIEW" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    const reviewObject = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
    await absentAtReview.put(a.tenantId, reviewObject.objectKey, Buffer.alloc(reviewObject.sizeBytes, 88));
    await expect(transitionDeliveryEvidence(db, absentAtReview, { ...reader, action: "REVIEW" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    expect(await db.deliveryEvidenceDecision.count({ where: { evidenceId: reviewObject.id } })).toBe(0);
    expect((await db.deliveryEvidence.findUniqueOrThrow({ where: { id: reviewObject.id } })).state).toBe("SUBMITTED");
    expect((await transitionDeliveryEvidence(db, store, { ...reader, action: "REVIEW" })).state).toBe("REVIEWED");
    const missing = new MockDeliveryEvidenceStore();
    await expect(transitionDeliveryEvidence(db, missing, { ...reader, action: "VERIFY_INTEGRITY" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    const object = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
    await missing.put(a.tenantId, object.objectKey, Buffer.from("tampered content"));
    await expect(transitionDeliveryEvidence(db, missing, { ...reader, action: "VERIFY_INTEGRITY" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    expect((await transitionDeliveryEvidence(db, store, { ...reader, action: "VERIFY_INTEGRITY" })).state).toBe("INTEGRITY_VERIFIED");
    await expect(transitionDeliveryEvidence(db, store, { ...reader, action: "VERIFY_INTEGRITY" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    expect((await db.delivery.findUniqueOrThrow({ where: { id: a.deliveryId } })).status).toBe("IN_TRANSIT");
    const row = await db.deliveryEvidence.findFirstOrThrow({ where: { tenantId: a.tenantId, deliveryId: a.deliveryId, state: "INTEGRITY_VERIFIED" } });
    const events = await db.auditEvent.findMany({ where: { entityType: "DeliveryEvidence", entityId: row.id } });
    expect(events.map((event) => event.action).sort()).toEqual(["DELIVERY_EVIDENCE_INTEGRITY_VERIFIED", "DELIVERY_EVIDENCE_READ", "DELIVERY_EVIDENCE_REVIEWED", "DELIVERY_EVIDENCE_SUBMITTED"].sort());
    expect(JSON.stringify({ row, events })).not.toContain(result.reference);
  });

  it("provisions separate evidence capabilities, safely remediates null expiry and propagates revocation", async () => {
    const owner = await makeActor(), submitter = await makeActor(), reviewer = await makeActor();
    await db.staffUser.update({ where: { id: owner.actorStaffUserId }, data: { role: "OWNER" } });
    await db.deliveryEvidenceMembership.create({ data: { tenantId: a.tenantId, staffId: owner.actorStaffUserId, active: true,
      canProvisionDelivery: true, provisionExpiresAt: later(2 * 86400000) } });
    // Synthetic legacy row: its enabled capability has no expiry and is deliberately unusable.
    await db.deliveryEvidenceMembership.create({ data: { tenantId: a.tenantId, staffId: submitter.actorStaffUserId, active: true, canSubmit: true } });
    const submitInput = { ...context(a, submitter), assignmentId: a.assignmentId, kind: "PHOTO" as const, bytes: Buffer.from(`provisioned-${tag}`) };
    await expect(submitDeliveryEvidence(db, store, submitInput)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    const buyer = await db.deliveryEvidenceTenant.findUniqueOrThrow({ where: { id: a.tenantId } });
    const preview = await previewSyntheticDeliveryGrants(buyer.buyerId, now);
    expect(preview.grantInventory).toContainEqual({ kind: "EVIDENCE_SUBMIT", subjectId: submitter.actorStaffUserId, version: 0, status: "NULL_EXPIRY" });
    const admin = { tenantId: a.tenantId, ...owner, now };
    const grant = { ...admin, kind: "EVIDENCE_SUBMIT" as const, subjectId: submitter.actorStaffUserId, action: "SET" as const,
      expectedVersion: 0, expiresAt: later(3600000), reasonCode: "RENEWAL" as const };
    await expect(provisionDeliveryGrant(db, { ...grant, tenantId: b.tenantId })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
    await expect(provisionDeliveryGrant(db, { ...grant, subjectId: owner.actorStaffUserId })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
    const racing = await Promise.allSettled([provisionDeliveryGrant(db, grant), provisionDeliveryGrant(db, grant)]);
    expect(racing.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const submitted = await submitDeliveryEvidence(db, store, submitInput);
    const reader = { ...context(a, reviewer), reference: submitted.reference };
    await expect(readDeliveryEvidence(db, store, reader)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    expect(await provisionDeliveryGrant(db, { ...admin, kind: "EVIDENCE_REVIEW", subjectId: reviewer.actorStaffUserId, action: "SET", expectedVersion: null,
      expiresAt: later(3600000), reasonCode: "ONBOARDING" })).toEqual({ version: 1, active: true });
    const membership = await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: { tenantId_staffId: { tenantId: a.tenantId, staffId: reviewer.actorStaffUserId } } });
    expect(membership).toMatchObject({ canReview: true, canSubmit: false, canManageDelivery: false, canProvisionDelivery: false });
    expect((await transitionDeliveryEvidence(db, store, { ...reader, action: "REVIEW" })).state).toBe("REVIEWED");
    const reviewerKey = { tenantId_staffId: { tenantId: a.tenantId, staffId: reviewer.actorStaffUserId } };
    await db.deliveryEvidenceMembership.update({ where: reviewerKey, data: { reviewGrantExpiresAt: now } });
    await expect(readDeliveryEvidence(db, store, reader)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await db.deliveryEvidenceMembership.update({ where: reviewerKey, data: { reviewGrantExpiresAt: later(3600000) } });
    expect(await provisionDeliveryGrant(db, { ...admin, kind: "EVIDENCE_REVIEW", subjectId: reviewer.actorStaffUserId, action: "REVOKE", expectedVersion: 1,
      reasonCode: "ACCESS_REMOVED" })).toEqual({ version: 2, active: false });
    await expect(readDeliveryEvidence(db, store, reader)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    const events = await db.auditEvent.findMany({ where: { actorId: owner.actorStaffUserId, entityType: "DeliveryGrant" } });
    expect(events).toHaveLength(3);
    expect(events.every((event) => (event.metadata as { tenantId: string }).tenantId === a.tenantId)).toBe(true);
    expect(await db.auditEvent.count({ where: { actorId: owner.actorStaffUserId, action: "DELIVERY_GRANT_REVOKED", entityId: reviewer.actorStaffUserId } })).toBe(1);
  });

  it("rejects cross-buyer access, substituted deliveries, forged references, unauthorized actors and duplicate bytes", async () => {
    const result = await submit(a, `isolated-${tag}`);
    const other = await submit(b, `other-scope-${tag}`);
    expect((await readDeliveryEvidence(db, store, { ...context(b, b.reviewer), reference: other.reference })).state).toBe("SUBMITTED");
    await expect(submit(a, `isolated-${tag}`)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(submitDeliveryEvidence(db, store, { ...context(b, b.submitter), deliveryId: a.deliveryId, assignmentId: a.assignmentId, kind: "PHOTO", bytes: Buffer.from("wrong-buyer") })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(readDeliveryEvidence(db, store, { ...context(b, b.reviewer), deliveryId: a.deliveryId, reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(readDeliveryEvidence(db, store, { ...context(a, b.reviewer), reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(readDeliveryEvidence(db, store, { ...context(a, a.reviewer), deliveryId: b.deliveryId, reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(readDeliveryEvidence(db, store, { ...context(a, a.reviewer), reference: "x".repeat(43) })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(readDeliveryEvidence(db, store, { ...context(a, a.reviewer), staffSessionId: "invalid", reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await db.staffUser.update({ where: { id: a.reviewer.actorStaffUserId }, data: { role: "SUPPORT" } });
    try { await expect(readDeliveryEvidence(db, store, { ...context(a, a.reviewer), reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError); }
    finally { await db.staffUser.update({ where: { id: a.reviewer.actorStaffUserId }, data: { role: "OPERATIONS" } }); }
    const future = later(86400000);
    const session = await db.staffSession.create({ data: { staffUserId: a.reviewer.actorStaffUserId, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: future, expiresAt: later(2 * 86400000) } });
    await expect(readDeliveryEvidence(db, store, { ...context(a, a.reviewer), staffSessionId: session.id, mfaVerifiedAt: future, now: future, reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    process.env.JATA_FOODS_ENV = "production";
    try { await expect(readDeliveryEvidence(db, store, { ...context(a, a.reviewer), reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError); }
    finally { process.env.JATA_FOODS_ENV = "test"; }
  });

  it("persists synthetic objects across test-adapter instances with authorized, audited content retrieval", async () => {
    const root = await mkdtemp(join(tmpdir(), "jata-evidence-integration-"));
    try {
      const persistent = await LocalTestDeliveryEvidenceStore.open(root);
      const result = await submitDeliveryEvidence(db, persistent, { ...context(a, a.submitter), assignmentId: a.assignmentId, kind: "PHOTO", bytes: Buffer.from(`persistent-${tag}`) });
      const reopened = await LocalTestDeliveryEvidenceStore.open(root);
      const reader = { ...context(a, a.reviewer), reference: result.reference };
      expect(Buffer.from(await readDeliveryEvidenceBytes(db, reopened, reader)).toString()).toBe(`persistent-${tag}`);
      await expect(readDeliveryEvidenceBytes(db, reopened, { ...context(b, b.reviewer), deliveryId: a.deliveryId, reference: result.reference })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
      await expect(transitionDeliveryEvidence(db, reopened, { ...context(b, b.reviewer), deliveryId: a.deliveryId, reference: result.reference, action: "REJECT", reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
      const evidence = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
      expect(await db.auditEvent.count({ where: { entityId: evidence.id, action: "DELIVERY_EVIDENCE_CONTENT_READ" } })).toBe(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("honors membership revocation and allows only a serially prior read during a concurrent revocation", async () => {
    const result = await submit(a, `membership-${tag}`);
    const reader = { ...context(a, a.reviewer), reference: result.reference };
    const membershipKey = { tenantId_staffId: { tenantId: a.tenantId, staffId: a.reviewer.actorStaffUserId } };
    const outcomes = await Promise.allSettled([
      db.deliveryEvidenceMembership.update({ where: membershipKey, data: { active: false } }),
      readDeliveryEvidence(db, store, reader),
    ]);
    expect(outcomes[0].status).toBe("fulfilled");
    try {
      await expect(readDeliveryEvidence(db, store, reader)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
      await expect(transitionDeliveryEvidence(db, store, { ...reader, action: "REVIEW" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
      await expect(revokeDeliveryEvidenceReference(db, store, { ...reader, reasonCode: "ACCESS_REVOKED" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
      await expect(readDeliveryEvidence(db, store, { ...reader, tenantId: "" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    } finally { await db.deliveryEvidenceMembership.update({ where: membershipKey, data: { active: true } }); }
  });

  it("retains separate reviewer decisions and revokes a reference without deleting evidence", async () => {
    const result = await submit(a, `decision-${tag}`);
    const otherReviewer = await makeActor();
    await db.deliveryEvidenceMembership.create({ data: { tenantId: a.tenantId, staffId: otherReviewer.actorStaffUserId, active: true, canReview: true, reviewGrantExpiresAt: later(86400000) } });
    const reviewer = { ...context(a, a.reviewer), reference: result.reference };
    const rejector = { ...context(a, otherReviewer), reference: result.reference };
    await transitionDeliveryEvidence(db, store, { ...reviewer, action: "REVIEW" });
    await transitionDeliveryEvidence(db, store, { ...rejector, action: "REJECT", reasonCode: "OTHER" });
    const evidence = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
    expect(evidence.reviewedById).toBe(a.reviewer.actorStaffUserId);
    const decisions = await db.deliveryEvidenceDecision.findMany({ where: { evidenceId: evidence.id } });
    expect(decisions.map((d) => [d.action, d.actorId])).toEqual(expect.arrayContaining([["REVIEWED", a.reviewer.actorStaffUserId], ["REJECTED", otherReviewer.actorStaffUserId]]));
    await expect(revokeDeliveryEvidenceReference(db, store, { ...context(b, b.reviewer), deliveryId: a.deliveryId, reference: result.reference, reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    expect(await revokeDeliveryEvidenceReference(db, store, { ...reviewer, reasonCode: "COMPROMISED" })).toEqual({ revoked: true });
    await expect(readDeliveryEvidenceBytes(db, store, reviewer)).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    await expect(revokeDeliveryEvidenceReference(db, store, { ...reviewer, reasonCode: "COMPROMISED" })).rejects.toBeInstanceOf(DeliveryEvidenceRejectedError);
    expect(await db.deliveryEvidence.count({ where: { id: evidence.id, referenceRevokedAt: now } })).toBe(1);
    expect(await db.deliveryEvidenceDecision.count({ where: { evidenceId: evidence.id, action: "REFERENCE_REVOKED" } })).toBe(1);
    expect(await db.auditEvent.count({ where: { entityId: evidence.id, action: "DELIVERY_EVIDENCE_REFERENCE_REVOKED" } })).toBe(1);
    expect(await store.read(a.tenantId, evidence.objectKey)).not.toBeNull();
  });

  it("detects one-sided audit tampering and decision deletion, but not privileged coordinated rewriting", async () => {
    const result = await submit(a, `audit-integrity-${tag}`);
    const reviewer = { ...context(a, a.reviewer), reference: result.reference };
    await transitionDeliveryEvidence(db, store, { ...reviewer, action: "REVIEW" });
    expect(await checkDeliveryEvidenceAudit(db, store, reviewer)).toEqual({ consistent: true, decisionsChecked: 1 });
    const evidence = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
    const event = await db.auditEvent.findFirstOrThrow({ where: { entityId: evidence.id, action: "DELIVERY_EVIDENCE_REVIEWED" } });
    const decision = await db.deliveryEvidenceDecision.findFirstOrThrow({ where: { evidenceId: evidence.id } });
    await expect(db.deliveryEvidenceDecision.create({ data: { evidenceId: evidence.id, tenantId: b.tenantId, deliveryId: a.deliveryId, actorId: b.reviewer.actorStaffUserId, action: "REVIEWED", correlationId: randomUUID() } })).rejects.toThrow();
    await db.auditEvent.update({ where: { id: event.id }, data: { actorId: a.submitter.actorStaffUserId } });
    expect((await checkDeliveryEvidenceAudit(db, store, reviewer)).consistent).toBe(false);
    await db.auditEvent.update({ where: { id: event.id }, data: { actorId: a.reviewer.actorStaffUserId } });
    expect((await checkDeliveryEvidenceAudit(db, store, reviewer)).consistent).toBe(true);
    await db.deliveryEvidenceDecision.delete({ where: { id: decision.id } });
    expect((await checkDeliveryEvidenceAudit(db, store, reviewer)).consistent).toBe(false);
  });

  it("stores and audits only one of two concurrent duplicate submissions", async () => {
    const content = `duplicate-race-${tag}`;
    const outcomes = await Promise.allSettled([submit(a, content), submit(a, content)]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rows = await db.deliveryEvidence.findMany({ where: { tenantId: a.tenantId, digest: createHash("sha256").update(content).digest("hex") } });
    expect(rows).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { entityId: rows[0].id, action: "DELIVERY_EVIDENCE_SUBMITTED" } })).toBe(1);
  });

  it("rolls back a rejection when its audit fails", async () => {
    const result = await submit(a, `rollback-${tag}`);
    const failingDb = db.$extends({ query: { auditEvent: { async create({ args, query }) {
      if (args.data.action === "DELIVERY_EVIDENCE_REJECTED") throw new Error("synthetic audit outage");
      return query(args);
    } } } }) as unknown as PrismaClient;
    const action = { ...context(a, a.reviewer), reference: result.reference, action: "REJECT" as const, reasonCode: "OTHER" as const };
    await expect(transitionDeliveryEvidence(failingDb, store, action)).rejects.toThrow("synthetic audit outage");
    expect((await readDeliveryEvidence(db, store, action)).state).toBe("SUBMITTED");
    const before = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
    expect(await db.deliveryEvidenceDecision.count({ where: { evidenceId: before.id } })).toBe(0);
    expect((await transitionDeliveryEvidence(db, store, action)).state).toBe("REJECTED");
    const evidence = await db.deliveryEvidence.findFirstOrThrow({ where: { referenceHash: createHash("sha256").update(result.reference).digest("hex") } });
    const event = await db.auditEvent.findFirstOrThrow({ where: { entityId: evidence.id, action: "DELIVERY_EVIDENCE_REJECTED" } });
    expect(event.metadata).toMatchObject({ tenantId: a.tenantId, deliveryId: a.deliveryId, correlationId: action.correlationId, reasonCode: "OTHER" });
  });

  it("serializes competing integrity acceptance and rejection", async () => {
    for (let iteration = 0; iteration < 4; iteration++) {
      const result = await submit(a, `race-${tag}-${iteration}`);
      const base = { ...context(a, a.reviewer), reference: result.reference };
      await transitionDeliveryEvidence(db, store, { ...base, action: "REVIEW" });
      const outcomes = await Promise.allSettled([
        transitionDeliveryEvidence(db, store, { ...base, action: "REJECT", reasonCode: "INSUFFICIENT_EVIDENCE" }),
        transitionDeliveryEvidence(db, store, { ...base, action: "VERIFY_INTEGRITY" }),
      ]);
      expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      const row = await db.deliveryEvidence.findFirstOrThrow({ where: { tenantId: a.tenantId, digest: createHash("sha256").update(`race-${tag}-${iteration}`).digest("hex") } });
      expect(["REJECTED", "INTEGRITY_VERIFIED"]).toContain(row.state);
      expect(await db.auditEvent.count({ where: { entityId: row.id, action: { in: ["DELIVERY_EVIDENCE_REJECTED", "DELIVERY_EVIDENCE_INTEGRITY_VERIFIED"] } } })).toBe(1);
    }
  });
});
