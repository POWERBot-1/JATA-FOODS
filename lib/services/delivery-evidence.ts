import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";
import { MockDeliveryEvidenceStore, type DeliveryEvidenceStore } from "./delivery-evidence-storage";
import { LocalTestDeliveryEvidenceStore } from "./delivery-evidence-local-test-storage";
import { evidenceAuditConsistent } from "./delivery-evidence-audit-integrity";

/** Internal sandbox only; no HTTP API, external storage or production verification. */
export class DeliveryEvidenceRejectedError extends Error {
  constructor() { super("Evidence request rejected"); this.name = "DeliveryEvidenceRejectedError"; }
}

type Context = { tenantId: string; deliveryId: string; actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; correlationId: string; now?: Date };
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function checkBoundary(input: Context, store: DeliveryEvidenceStore): Date {
  const now = input.now ?? new Date();
  if (!isIsolatedDeliveryTest() || process.env.ENABLE_DELIVERY_EVIDENCE_SANDBOX !== "true" || process.env.DELIVERY_PROVIDER !== "mock" ||
      !["development", "test", "staging"].includes(process.env.JATA_FOODS_ENV ?? "") ||
      !((store instanceof MockDeliveryEvidenceStore && Object.getPrototypeOf(store) === MockDeliveryEvidenceStore.prototype) ||
        (process.env.NODE_ENV === "test" && store instanceof LocalTestDeliveryEvidenceStore && Object.getPrototypeOf(store) === LocalTestDeliveryEvidenceStore.prototype)) ||
      !safeId(input.tenantId) || !safeId(input.deliveryId) ||
      !safeId(input.actorStaffUserId) || !safeId(input.staffSessionId) ||
      typeof input.correlationId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(input.correlationId) ||
      !(input.mfaVerifiedAt instanceof Date) || !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeliveryEvidenceRejectedError();
  }
  return now;
}

async function authorize(tx: Prisma.TransactionClient, input: Context, now: Date, capability: "submit" | "review" | "read") {
  const [session, actor, membership] = await Promise.all([
    tx.staffSession.findUnique({ where: { id: input.staffSessionId } }),
    tx.staffUser.findUnique({ where: { id: input.actorStaffUserId }, include: { mfaCredential: true } }),
    tx.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId: input.tenantId, staffId: input.actorStaffUserId } }, include: { tenant: true } }),
  ]);
  if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt || session.expiresAt <= now ||
      session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime() || !actor || actor.status !== "ACTIVE" ||
      !["OWNER", "OPERATIONS"].includes(actor.role) || !actor.mfaEnforced || !actor.mfaCredential?.enabledAt ||
      !actor.mfaCredential.verifiedAt || input.mfaVerifiedAt < actor.mfaCredential.enabledAt || input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
      !membership?.active ||
      (capability === "submit" && !(membership.canSubmit && membership.submitGrantExpiresAt && membership.submitGrantExpiresAt > now)) ||
      (capability === "review" && !(membership.canReview && membership.reviewGrantExpiresAt && membership.reviewGrantExpiresAt > now)) ||
      (capability === "read" && !(membership.canSubmit && membership.submitGrantExpiresAt && membership.submitGrantExpiresAt > now) &&
        !(membership.canReview && membership.reviewGrantExpiresAt && membership.reviewGrantExpiresAt > now))) {
    throw new DeliveryEvidenceRejectedError();
  }
  return membership.tenant.buyerId;
}

function validateReference(reference: unknown): asserts reference is string {
  if (typeof reference !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(reference) || Buffer.from(reference, "base64url").toString("base64url") !== reference) {
    throw new DeliveryEvidenceRejectedError();
  }
}

async function audit(tx: Prisma.TransactionClient, input: Context, eventId: string, action: string, now: Date, reasonCode?: string, decisionId?: string) {
  await tx.auditEvent.create({ data: { actorId: input.actorStaffUserId, entityType: "DeliveryEvidence", entityId: eventId, action,
    metadata: { tenantId: input.tenantId, deliveryId: input.deliveryId, correlationId: input.correlationId,
      ...(reasonCode ? { reasonCode } : {}), ...(decisionId ? { decisionId } : {}) }, createdAt: now } });
}

/** Returns a random opaque reference once; references alone confer no access. */
export async function submitDeliveryEvidence(db: PrismaClient, store: DeliveryEvidenceStore, input: Context & {
  assignmentId: string; kind: "HANDOVER_STATEMENT" | "PHOTO"; bytes: Uint8Array;
}) {
  const now = checkBoundary(input, store);
  if (!safeId(input.assignmentId) || !["HANDOVER_STATEMENT", "PHOTO"].includes(input.kind) ||
      !(input.bytes instanceof Uint8Array) || input.bytes.byteLength < 1 || input.bytes.byteLength > 262144) throw new DeliveryEvidenceRejectedError();
  const bytes = Uint8Array.from(input.bytes);
  const digest = hash(bytes), reference = randomBytes(32).toString("base64url"), objectKey = randomUUID();
  try {
    const evidence = await db.$transaction(async (tx) => {
      const buyerId = await authorize(tx, input, now, "submit");
      const assignment = await tx.deliveryAssignment.findUnique({ where: { id: input.assignmentId }, include: { delivery: { include: { order: true } } } });
      if (!assignment || assignment.deliveryId !== input.deliveryId || assignment.status !== "ACCEPTED" ||
          assignment.delivery.order.buyerId !== buyerId || assignment.delivery.driverReference !== assignment.driverId ||
          !["PICKED_UP", "IN_TRANSIT"].includes(assignment.delivery.status)) throw new DeliveryEvidenceRejectedError();
      if (await tx.deliveryEvidence.findUnique({ where: { tenantId_digest: { tenantId: input.tenantId, digest } } })) throw new DeliveryEvidenceRejectedError();
      // Mock store is process-local and non-transactional. A failed or ambiguous commit may leave an orphan.
      await store.put(input.tenantId, objectKey, bytes);
      const created = await tx.deliveryEvidence.create({ data: { tenantId: input.tenantId, deliveryId: input.deliveryId,
        assignmentId: input.assignmentId, kind: input.kind, referenceHash: hash(reference), referenceExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000), objectKey, digest, sizeBytes: bytes.byteLength,
        submittedById: input.actorStaffUserId, submittedAt: now } });
      await audit(tx, input, created.id, "DELIVERY_EVIDENCE_SUBMITTED", now);
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return { reference, state: evidence.state };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new DeliveryEvidenceRejectedError();
    throw error;
  }
}

async function scopedEvidence(tx: Prisma.TransactionClient, input: Context, reference: string, buyerId: string, now: Date) {
  const evidence = await tx.deliveryEvidence.findFirst({ where: { tenantId: input.tenantId, deliveryId: input.deliveryId, referenceHash: hash(reference) },
    include: { assignment: { include: { delivery: { include: { order: true } } } } } });
  if (!evidence || evidence.referenceExpiresAt <= now || evidence.referenceRevokedAt || evidence.assignment.deliveryId !== input.deliveryId || evidence.assignment.delivery.order.buyerId !== buyerId) throw new DeliveryEvidenceRejectedError();
  return evidence;
}

/** Review and mock integrity check never change Delivery or assert real-world delivery. */
export async function transitionDeliveryEvidence(db: PrismaClient, store: DeliveryEvidenceStore, input: Context & {
  reference: string; action: "REVIEW" | "REJECT" | "VERIFY_INTEGRITY"; reasonCode?: "INTEGRITY_MISMATCH" | "INSUFFICIENT_EVIDENCE" | "OTHER";
}) {
  const now = checkBoundary(input, store);
  validateReference(input.reference);
  if (!["REVIEW", "REJECT", "VERIFY_INTEGRITY"].includes(input.action) ||
      (input.action === "REJECT" && !["INTEGRITY_MISMATCH", "INSUFFICIENT_EVIDENCE", "OTHER"].includes(input.reasonCode ?? "")) ||
      (input.action !== "REJECT" && input.reasonCode !== undefined)) throw new DeliveryEvidenceRejectedError();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const buyerId = await authorize(tx, input, now, "review");
        const evidence = await scopedEvidence(tx, input, input.reference, buyerId, now);
        if (evidence.submittedById === input.actorStaffUserId || evidence.assignment.status !== "ACCEPTED" ||
            evidence.assignment.delivery.driverReference !== evidence.assignment.driverId ||
            !["PICKED_UP", "IN_TRANSIT"].includes(evidence.assignment.delivery.status)) throw new DeliveryEvidenceRejectedError();
        if ((input.action === "REVIEW" && evidence.state !== "SUBMITTED") ||
            (input.action === "REJECT" && !["SUBMITTED", "REVIEWED"].includes(evidence.state)) ||
            (input.action === "VERIFY_INTEGRITY" && evidence.state !== "REVIEWED")) throw new DeliveryEvidenceRejectedError();
        if (input.action === "REVIEW" || input.action === "VERIFY_INTEGRITY") {
          const bytes = await store.read(input.tenantId, evidence.objectKey);
          if (!bytes || bytes.byteLength !== evidence.sizeBytes || hash(bytes) !== evidence.digest) throw new DeliveryEvidenceRejectedError();
        }
        const state = input.action === "REVIEW" ? "REVIEWED" : input.action === "REJECT" ? "REJECTED" : "INTEGRITY_VERIFIED";
        const changed = await tx.deliveryEvidence.updateMany({ where: { id: evidence.id, state: evidence.state, referenceRevokedAt: null }, data: { state,
          ...(input.action === "REVIEW" ? { reviewedById: input.actorStaffUserId, reviewedAt: now } : {}),
          ...(input.action === "VERIFY_INTEGRITY" ? { verifiedAt: now } : {}) } });
        if (changed.count !== 1) throw new DeliveryEvidenceRejectedError();
        const decision = await tx.deliveryEvidenceDecision.create({ data: { evidenceId: evidence.id, tenantId: input.tenantId,
          deliveryId: input.deliveryId, actorId: input.actorStaffUserId, action: state, correlationId: input.correlationId,
          ...(input.action === "REJECT" ? { reasonCode: input.reasonCode } : {}), createdAt: now } });
        await audit(tx, input, evidence.id, `DELIVERY_EVIDENCE_${state}`, now, input.action === "REJECT" ? input.reasonCode : undefined, decision.id);
        return { state };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isDeliveryTransactionConflict(error) && attempt < 2) { await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1))); continue; }
      throw error;
    }
  }
  throw new DeliveryEvidenceRejectedError();
}

/** Revocation denies future use without deleting evidence or changing its review state. */
export async function revokeDeliveryEvidenceReference(db: PrismaClient, store: DeliveryEvidenceStore, input: Context & {
  reference: string; reasonCode: "COMPROMISED" | "ACCESS_REVOKED" | "OTHER";
}) {
  const now = checkBoundary(input, store);
  validateReference(input.reference);
  if (!["COMPROMISED", "ACCESS_REVOKED", "OTHER"].includes(input.reasonCode)) throw new DeliveryEvidenceRejectedError();
  return db.$transaction(async (tx) => {
    const buyerId = await authorize(tx, input, now, "review");
    const evidence = await scopedEvidence(tx, input, input.reference, buyerId, now);
    if (evidence.submittedById === input.actorStaffUserId) throw new DeliveryEvidenceRejectedError();
    const changed = await tx.deliveryEvidence.updateMany({ where: { id: evidence.id, referenceRevokedAt: null }, data: { referenceRevokedAt: now } });
    if (changed.count !== 1) throw new DeliveryEvidenceRejectedError();
    const decision = await tx.deliveryEvidenceDecision.create({ data: { evidenceId: evidence.id, tenantId: input.tenantId,
      deliveryId: input.deliveryId, actorId: input.actorStaffUserId, action: "REFERENCE_REVOKED", correlationId: input.correlationId,
      reasonCode: input.reasonCode, createdAt: now } });
    await audit(tx, input, evidence.id, "DELIVERY_EVIDENCE_REFERENCE_REVOKED", now, input.reasonCode, decision.id);
    return { revoked: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** Returns a checked copy only after authorization and its access audit commit. */
export async function readDeliveryEvidenceBytes(db: PrismaClient, store: DeliveryEvidenceStore, input: Context & { reference: string }) {
  const now = checkBoundary(input, store);
  validateReference(input.reference);
  return db.$transaction(async (tx) => {
    const buyerId = await authorize(tx, input, now, "read");
    const evidence = await scopedEvidence(tx, input, input.reference, buyerId, now);
    const bytes = await store.read(input.tenantId, evidence.objectKey);
    if (!bytes || bytes.byteLength !== evidence.sizeBytes || hash(bytes) !== evidence.digest) throw new DeliveryEvidenceRejectedError();
    await audit(tx, input, evidence.id, "DELIVERY_EVIDENCE_CONTENT_READ", now);
    return Uint8Array.from(bytes);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** Detects mismatched decision/audit pairs; not tamper-proof against privileged writers. */
export async function checkDeliveryEvidenceAudit(db: PrismaClient, store: DeliveryEvidenceStore, input: Context & { reference: string }) {
  const now = checkBoundary(input, store);
  validateReference(input.reference);
  return db.$transaction(async (tx) => {
    const buyerId = await authorize(tx, input, now, "review");
    const evidence = await scopedEvidence(tx, input, input.reference, buyerId, now);
    const [decisions, events] = await Promise.all([
      tx.deliveryEvidenceDecision.findMany({ where: { evidenceId: evidence.id } }),
      tx.auditEvent.findMany({ where: { entityType: "DeliveryEvidence", entityId: evidence.id,
        action: { in: ["DELIVERY_EVIDENCE_SUBMITTED", "DELIVERY_EVIDENCE_REVIEWED", "DELIVERY_EVIDENCE_REJECTED", "DELIVERY_EVIDENCE_INTEGRITY_VERIFIED", "DELIVERY_EVIDENCE_REFERENCE_REVOKED"] } } }),
    ]);
    const consistent = evidenceAuditConsistent(evidence, decisions, events);
    await audit(tx, input, evidence.id, "DELIVERY_EVIDENCE_AUDIT_CHECKED", now);
    return { consistent, decisionsChecked: decisions.length };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function readDeliveryEvidence(db: PrismaClient, store: DeliveryEvidenceStore, input: Context & { reference: string }) {
  const now = checkBoundary(input, store);
  validateReference(input.reference);
  return db.$transaction(async (tx) => {
    const buyerId = await authorize(tx, input, now, "read");
    const evidence = await scopedEvidence(tx, input, input.reference, buyerId, now);
    await audit(tx, input, evidence.id, "DELIVERY_EVIDENCE_READ", now);
    return { kind: evidence.kind, state: evidence.state, sizeBytes: evidence.sizeBytes, submittedAt: evidence.submittedAt, reviewedAt: evidence.reviewedAt, verifiedAt: evidence.verifiedAt };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
