import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { isRecentMfaVerification } from "./staff-sessions";

/** This workflow cannot verify a real representative; no production adapter or route exists. */
export class SyntheticBootstrapRejectedError extends Error {
  constructor() { super("Synthetic bootstrap request rejected"); this.name = "SyntheticBootstrapRejectedError"; }
}
const url = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const hashFormat = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const reject = (): never => { throw new SyntheticBootstrapRejectedError(); };
function gate(now: Date) {
  const key = process.env.DELIVERY_BOOTSTRAP_SYNTHETIC_KEY ?? "";
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" || process.env.JATA_FOODS_INTEGRATION !== "1" ||
      process.env.ENABLE_DELIVERY_BOOTSTRAP_SYNTHETIC !== "true" || process.env.DELIVERY_PROVIDER !== "mock" || process.env.DATABASE_URL !== url ||
      Buffer.byteLength(key) < 32 || key.startsWith("REPLACE_") || !(now instanceof Date) || !Number.isFinite(now.getTime())) reject();
  return key;
}
async function withDb<T>(run: (db: PrismaClient) => Promise<T>): Promise<T> {
  // Never accept a caller-supplied client: this is locked to the synthetic CI target.
  const db = createDbClient(url);
  try { return await run(db); } finally { await db.$disconnect(); }
}

type Claims = { purpose: "INITIAL" | "REPLACE" | "REVOKE"; buyerId: string; tenantId: string | null;
  oldDelegatorId: string | null; expectedOldVersion: number | null; newDelegatorId: string | null;
  grantExpiresAt: number | null; representativeHash: string; requesterPrincipalId: string; requestEvidenceHash: string; delegationEvidenceHash: string;
  nonce: string; expiresAt: number };
type Principal = { actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date; now?: Date };

function parseClaim(token: string, now: Date, key: string): Claims {
  if (typeof token !== "string" || token.length > 4096) return reject();
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]{1,3500}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return reject();
  const actual = Buffer.from(parts[1], "base64url"), expected = createHmac("sha256", key).update(parts[0]).digest();
  if (actual.length !== expected.length || actual.toString("base64url") !== parts[1] || !timingSafeEqual(actual, expected)) return reject();
  let object: unknown;
  try { object = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { return reject(); }
  if (!object || typeof object !== "object" || Array.isArray(object)) return reject();
  const c = object as Record<string, unknown>;
  const fields = ["version", "purpose", "buyerId", "tenantId", "oldDelegatorId", "expectedOldVersion", "newDelegatorId", "grantExpiresAt", "representativeHash", "requesterPrincipalId", "requestEvidenceHash", "delegationEvidenceHash", "nonce", "expiresAt"];
  if (Object.keys(c).length !== fields.length || Object.keys(c).some((k) => !fields.includes(k)) || c.version !== 1 ||
      !["INITIAL", "REPLACE", "REVOKE"].includes(String(c.purpose)) || !id(c.buyerId) ||
      !hashFormat(c.representativeHash) || !id(c.requesterPrincipalId) || !hashFormat(c.requestEvidenceHash) || !hashFormat(c.delegationEvidenceHash) ||
      c.requestEvidenceHash === c.delegationEvidenceHash || typeof c.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(c.nonce) ||
      Buffer.from(c.nonce, "base64url").toString("base64url") !== c.nonce || typeof c.expiresAt !== "number" || !Number.isSafeInteger(c.expiresAt) ||
      c.expiresAt <= now.getTime() || c.expiresAt > now.getTime() + 15 * 60000) return reject();
  if (c.purpose === "INITIAL") {
    if (c.tenantId !== null || c.oldDelegatorId !== null || c.expectedOldVersion !== null) return reject();
  } else if (!id(c.tenantId) || !id(c.oldDelegatorId) || !Number.isSafeInteger(c.expectedOldVersion) || Number(c.expectedOldVersion) < 0) return reject();
  if (c.purpose === "REVOKE") {
    if (c.newDelegatorId !== null || c.grantExpiresAt !== null) return reject();
  } else if (!id(c.newDelegatorId) || c.newDelegatorId === c.oldDelegatorId || typeof c.grantExpiresAt !== "number" ||
      !Number.isSafeInteger(c.grantExpiresAt) || c.grantExpiresAt <= now.getTime() || c.grantExpiresAt > now.getTime() + 90 * 86400000) return reject();
  return c as unknown as Claims;
}

async function authorized(tx: Prisma.TransactionClient, buyerId: string, principal: Principal, role: "SECURITY" | "OWNER", capability: "canReview" | "canApprove", now: Date) {
  if (!id(principal.actorStaffUserId) || !id(principal.staffSessionId) || !(principal.mfaVerifiedAt instanceof Date) || !isRecentMfaVerification(principal.mfaVerifiedAt, now)) return reject();
  const [session, user, authority] = await Promise.all([
    tx.staffSession.findUnique({ where: { id: principal.staffSessionId } }),
    tx.staffUser.findUnique({ where: { id: principal.actorStaffUserId }, include: { mfaCredential: true } }),
    tx.deliveryBootstrapAuthority.findUnique({ where: { buyerId_staffId: { buyerId, staffId: principal.actorStaffUserId } } }),
  ]);
  if (!session || session.staffUserId !== principal.actorStaffUserId || session.revokedAt || session.expiresAt <= now ||
      session.createdAt > now || now.getTime() - session.createdAt.getTime() > 5 * 60000 ||
      session.mfaVerifiedAt.getTime() !== principal.mfaVerifiedAt.getTime() || !user || user.role !== role || user.status !== "ACTIVE" ||
      !user.mfaEnforced || !user.mfaCredential?.verifiedAt || !user.mfaCredential.enabledAt ||
      principal.mfaVerifiedAt < user.mfaCredential.verifiedAt || principal.mfaVerifiedAt < user.mfaCredential.enabledAt ||
      !authority?.active || !authority[capability] || !authority.expiresAt || authority.expiresAt <= now) return reject();
  return authority.version;
}

async function audit(tx: Prisma.TransactionClient, requestId: string, actorId: string | null, action: string, metadata: Prisma.InputJsonValue, now: Date) {
  await tx.auditEvent.create({ data: { actorId, action, entityType: "DeliveryBootstrapRequest", entityId: requestId, metadata, createdAt: now } });
}

/** Signed synthetic claims are test fixtures, not buyer identity or authority. */
export async function requestSyntheticBootstrap(token: string, now = new Date()) {
  const c = parseClaim(token, now, gate(now));
  return withDb((db) => db.$transaction(async (tx) => {
    const buyer = await tx.buyer.findUnique({ where: { id: c.buyerId }, include: { evidenceTenant: true } });
    if (!buyer || buyer.status !== "ACTIVE") return reject();
    if (c.purpose === "INITIAL" ? !!buyer.evidenceTenant : buyer.evidenceTenant?.id !== c.tenantId) return reject();
    if (c.newDelegatorId) {
      const target = await tx.staffUser.findUnique({ where: { id: c.newDelegatorId }, include: { mfaCredential: true } });
      if (!target || target.status !== "ACTIVE" || target.role !== "OWNER" || !target.mfaEnforced || !target.mfaCredential?.enabledAt || !target.mfaCredential.verifiedAt) return reject();
    }
    if (c.purpose !== "INITIAL") {
      const old = await tx.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId: c.tenantId!, staffId: c.oldDelegatorId! } } });
      if (!old || !old.active || old.provisionGrantVersion !== c.expectedOldVersion || (c.purpose === "REVOKE" && !old.canProvisionDelivery)) return reject();
    }
    const slot = c.purpose === "INITIAL" ? `INITIAL:${c.buyerId}` : `DELEGATOR:${c.tenantId}:${c.oldDelegatorId}`;
    const request = await tx.deliveryBootstrapRequest.create({ data: { purpose: c.purpose, activeKey: slot, challengeHash: digest(c.nonce), buyerId: c.buyerId,
      tenantId: c.tenantId, oldDelegatorId: c.oldDelegatorId, expectedOldVersion: c.expectedOldVersion, newDelegatorId: c.newDelegatorId,
      grantExpiresAt: c.grantExpiresAt === null ? null : new Date(c.grantExpiresAt), representativeHash: c.representativeHash, requesterPrincipalId: c.requesterPrincipalId,
      requestEvidenceHash: c.requestEvidenceHash, delegationEvidenceHash: c.delegationEvidenceHash, challengeExpiresAt: new Date(c.expiresAt), createdAt: now } });
    await audit(tx, request.id, null, "SYNTHETIC_BOOTSTRAP_REQUESTED", { buyerId: c.buyerId, purpose: c.purpose, representativeHash: c.representativeHash, requesterPrincipalId: c.requesterPrincipalId,
      requestEvidenceHash: c.requestEvidenceHash, delegationEvidenceHash: c.delegationEvidenceHash }, now);
    return { requestId: request.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

/** A Security-role reviewer is not itself sufficient: explicit buyer-scoped authority is also required. */
export async function reviewSyntheticBootstrap(requestId: string, principal: Principal) {
  const now = principal.now ?? new Date(); gate(now);
  if (!id(requestId)) return reject();
  return withDb((db) => db.$transaction(async (tx) => {
    const r = await tx.deliveryBootstrapRequest.findUnique({ where: { id: requestId } });
    if (!r || r.status !== "PENDING" || r.challengeExpiresAt <= now || r.requesterPrincipalId === principal.actorStaffUserId || r.newDelegatorId === principal.actorStaffUserId || r.oldDelegatorId === principal.actorStaffUserId) return reject();
    const reviewerAuthorityVersion = await authorized(tx, r.buyerId, principal, "SECURITY", "canReview", now);
    await tx.deliveryBootstrapRequest.update({ where: { id: r.id }, data: { status: "REVIEWED", reviewerId: principal.actorStaffUserId,
      reviewerSessionId: principal.staffSessionId, reviewerMfaAt: principal.mfaVerifiedAt, reviewerAuthorityVersion, reviewedAt: now } });
    await audit(tx, r.id, principal.actorStaffUserId, "SYNTHETIC_BOOTSTRAP_REVIEWED", { buyerId: r.buyerId, purpose: r.purpose,
      requestEvidenceHash: r.requestEvidenceHash, delegationEvidenceHash: r.delegationEvidenceHash, reviewerAuthorityVersion }, now);
    return { reviewed: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

/** Cancelled/expired requests retain their consumed nonce; a fresh challenge is required. */
export async function revokeSyntheticBootstrapRequest(requestId: string, principal: Principal) {
  const now = principal.now ?? new Date(); gate(now);
  if (!id(requestId)) return reject();
  return withDb((db) => db.$transaction(async (tx) => {
    const r = await tx.deliveryBootstrapRequest.findUnique({ where: { id: requestId } });
    if (!r || !["PENDING", "REVIEWED"].includes(r.status)) return reject();
    await authorized(tx, r.buyerId, principal, "SECURITY", "canReview", now);
    await tx.deliveryBootstrapRequest.update({ where: { id: r.id }, data: { status: "REVOKED", activeKey: null, completedAt: now } });
    await audit(tx, r.id, principal.actorStaffUserId, "SYNTHETIC_BOOTSTRAP_REQUEST_REVOKED", { buyerId: r.buyerId, purpose: r.purpose }, now);
    return { revoked: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function approveSyntheticBootstrap(requestId: string, principal: Principal) {
  const now = principal.now ?? new Date(); gate(now);
  if (!id(requestId)) return reject();
  return withDb((db) => db.$transaction(async (tx) => {
    const r = await tx.deliveryBootstrapRequest.findUnique({ where: { id: requestId } });
    if (!r || r.status !== "REVIEWED" || r.challengeExpiresAt <= now || !r.reviewerId || !r.reviewerSessionId || !r.reviewerMfaAt ||
        r.reviewerId === principal.actorStaffUserId || r.requesterPrincipalId === principal.actorStaffUserId || r.reviewerAuthorityVersion === null || r.newDelegatorId === principal.actorStaffUserId || r.oldDelegatorId === principal.actorStaffUserId ||
        (r.grantExpiresAt && r.grantExpiresAt <= now)) return reject();
    await authorized(tx, r.buyerId, principal, "OWNER", "canApprove", now);
    const currentReviewVersion = await authorized(tx, r.buyerId, { actorStaffUserId: r.reviewerId, staffSessionId: r.reviewerSessionId, mfaVerifiedAt: r.reviewerMfaAt }, "SECURITY", "canReview", now);
    if (currentReviewVersion !== r.reviewerAuthorityVersion) return reject();
    const buyer = await tx.buyer.findUnique({ where: { id: r.buyerId }, include: { evidenceTenant: true } });
    if (!buyer || buyer.status !== "ACTIVE" || (r.purpose === "INITIAL" ? !!buyer.evidenceTenant : buyer.evidenceTenant?.id !== r.tenantId)) return reject();
    if (r.newDelegatorId) {
      const target = await tx.staffUser.findUnique({ where: { id: r.newDelegatorId }, include: { mfaCredential: true } });
      if (!target || target.role !== "OWNER" || target.status !== "ACTIVE" || !target.mfaEnforced || !target.mfaCredential?.enabledAt || !target.mfaCredential.verifiedAt) return reject();
    }
    const tenant = r.purpose === "INITIAL" ? await tx.deliveryEvidenceTenant.create({ data: { buyerId: r.buyerId } }) : buyer.evidenceTenant!;
    if (r.purpose !== "INITIAL") {
      const old = await tx.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId: tenant.id, staffId: r.oldDelegatorId! } } });
      if (!old || !old.active || old.provisionGrantVersion !== r.expectedOldVersion || (r.purpose === "REVOKE" && !old.canProvisionDelivery)) return reject();
      await tx.deliveryEvidenceMembership.update({ where: { tenantId_staffId: { tenantId: tenant.id, staffId: r.oldDelegatorId! } }, data: {
        canProvisionDelivery: false, provisionExpiresAt: null, provisionGrantVersion: { increment: 1 } } });
      await audit(tx, r.id, principal.actorStaffUserId, "SYNTHETIC_DELEGATOR_REVOKED", { buyerId: r.buyerId, tenantId: tenant.id, subjectId: r.oldDelegatorId!, version: old.provisionGrantVersion + 1 }, now);
    }
    if (r.newDelegatorId && r.grantExpiresAt) {
      const prior = await tx.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId: tenant.id, staffId: r.newDelegatorId } } });
      if (prior && (!prior.active || prior.canProvisionDelivery)) return reject();
      if (prior) await tx.deliveryEvidenceMembership.update({ where: { tenantId_staffId: { tenantId: tenant.id, staffId: r.newDelegatorId } }, data: {
        canProvisionDelivery: true, provisionExpiresAt: r.grantExpiresAt, provisionGrantVersion: { increment: 1 } } });
      else await tx.deliveryEvidenceMembership.create({ data: { tenantId: tenant.id, staffId: r.newDelegatorId, active: true,
        canProvisionDelivery: true, provisionExpiresAt: r.grantExpiresAt, provisionGrantVersion: 1 } });
      await audit(tx, r.id, principal.actorStaffUserId, "SYNTHETIC_DELEGATOR_GRANTED", { buyerId: r.buyerId, tenantId: tenant.id, subjectId: r.newDelegatorId,
        expiresAt: r.grantExpiresAt.toISOString(), version: (prior?.provisionGrantVersion ?? 0) + 1, delegationEvidenceHash: r.delegationEvidenceHash }, now);
    }
    await tx.deliveryBootstrapRequest.update({ where: { id: r.id }, data: { status: "APPROVED", tenantId: tenant.id, activeKey: null, approverId: principal.actorStaffUserId, completedAt: now } });
    await audit(tx, r.id, principal.actorStaffUserId, "SYNTHETIC_BOOTSTRAP_APPROVED", { buyerId: r.buyerId, tenantId: tenant.id, purpose: r.purpose, reviewerId: r.reviewerId }, now);
    return { tenantId: tenant.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

/** Synthetic fixture authority revocation; reactivation never restores earlier reviews. */
export async function revokeSyntheticReviewAuthority(buyerId: string, reviewerId: string, expectedVersion: number, principal: Principal) {
  const now = principal.now ?? new Date(); gate(now);
  if (!id(buyerId) || !id(reviewerId) || reviewerId === principal.actorStaffUserId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) return reject();
  return withDb((db) => db.$transaction(async (tx) => {
    await authorized(tx, buyerId, principal, "OWNER", "canApprove", now);
    const authority = await tx.deliveryBootstrapAuthority.findUnique({ where: { buyerId_staffId: { buyerId, staffId: reviewerId } } });
    if (!authority || !authority.active || !authority.canReview || authority.version !== expectedVersion) return reject();
    await tx.deliveryBootstrapAuthority.update({ where: { buyerId_staffId: { buyerId, staffId: reviewerId } }, data: { active: false, version: { increment: 1 } } });
    await tx.auditEvent.create({ data: { actorId: principal.actorStaffUserId, entityType: "DeliveryBootstrapAuthority", entityId: reviewerId,
      action: "SYNTHETIC_REVIEW_AUTHORITY_REVOKED", metadata: { buyerId, reviewerId, oldVersion: expectedVersion, version: expectedVersion + 1 }, createdAt: now } });
    return { revoked: true, version: expectedVersion + 1 };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
