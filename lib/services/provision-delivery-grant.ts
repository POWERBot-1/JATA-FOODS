import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { isTransactionConflict } from "./transaction-conflict";
import { isRecentMfaVerification } from "./staff-sessions";
import { isDeliveryTenantId } from "./delivery-tenant-scope";

export class DeliveryGrantRejectedError extends Error {
  constructor() { super("Delivery grant request rejected"); this.name = "DeliveryGrantRejectedError"; }
}
type GrantKind = "STAFF" | "DRIVER" | "PARTNER" | "EVIDENCE_SUBMIT" | "EVIDENCE_REVIEW";
type GrantInput = {
  tenantId: string; actorStaffUserId: string; staffSessionId: string; mfaVerifiedAt: Date;
  kind: GrantKind; subjectId: string; action: "SET" | "REVOKE"; expectedVersion: number | null;
  expiresAt?: Date; reasonCode: "ONBOARDING" | "RENEWAL" | "ACCESS_REMOVED" | "OTHER"; now?: Date;
};
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const maxGrantMs = 90 * 86400000;

/** Tenant delegation must have been provisioned separately; this API cannot grant delegation. */
export async function provisionDeliveryGrant(db: PrismaClient, input: GrantInput) {
  if (!isIsolatedDeliveryTest()) throw new DeliveryGrantRejectedError();
  const now = input.now ?? new Date();
  if (!isDeliveryTenantId(input.tenantId) || !id(input.actorStaffUserId) || !id(input.staffSessionId) || !id(input.subjectId) ||
      !(now instanceof Date) || !Number.isFinite(now.getTime()) || !(input.mfaVerifiedAt instanceof Date) || !isRecentMfaVerification(input.mfaVerifiedAt, now) ||
      !["STAFF", "DRIVER", "PARTNER", "EVIDENCE_SUBMIT", "EVIDENCE_REVIEW"].includes(input.kind) || !["SET", "REVOKE"].includes(input.action) ||
      !["ONBOARDING", "RENEWAL", "ACCESS_REMOVED", "OTHER"].includes(input.reasonCode) ||
      !(input.expectedVersion === null || (Number.isSafeInteger(input.expectedVersion) && input.expectedVersion >= 0)) ||
      (["STAFF", "EVIDENCE_SUBMIT", "EVIDENCE_REVIEW"].includes(input.kind) && input.subjectId === input.actorStaffUserId) ||
      (input.action === "SET" && (!(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime()) || input.expiresAt <= now || input.expiresAt.getTime() - now.getTime() > maxGrantMs)) ||
      (input.action === "REVOKE" && input.expiresAt !== undefined)) throw new DeliveryGrantRejectedError();

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
    const [session, actor, authority] = await Promise.all([
      tx.staffSession.findUnique({ where: { id: input.staffSessionId } }),
      tx.staffUser.findUnique({ where: { id: input.actorStaffUserId }, include: { mfaCredential: true } }),
      tx.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId: input.tenantId, staffId: input.actorStaffUserId } } }),
    ]);
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt || session.expiresAt <= now ||
        session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime() || !actor || actor.status !== "ACTIVE" || actor.role !== "OWNER" ||
        !actor.mfaEnforced || !actor.mfaCredential?.enabledAt || !actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt || input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        !authority?.active || !authority.canProvisionDelivery || !authority.provisionExpiresAt || authority.provisionExpiresAt <= now ||
        (input.action === "SET" && input.expiresAt! > authority.provisionExpiresAt)) throw new DeliveryGrantRejectedError();

    let oldVersion: number | null; let oldActive: boolean; let oldExpiry: Date | null;
    if (input.kind === "STAFF" || input.kind === "EVIDENCE_SUBMIT" || input.kind === "EVIDENCE_REVIEW") {
      const [subject, existing] = await Promise.all([
        tx.staffUser.findUnique({ where: { id: input.subjectId } }),
        tx.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId: input.tenantId, staffId: input.subjectId } } }),
      ]);
      // Never reactivate a membership, alter unrelated rights, or modify a delegator.
      if (!subject || subject.status !== "ACTIVE" || !["OWNER", "OPERATIONS"].includes(subject.role) ||
          (existing && (!existing.active || existing.canProvisionDelivery))) throw new DeliveryGrantRejectedError();
      const staff = input.kind === "STAFF", submit = input.kind === "EVIDENCE_SUBMIT";
      oldVersion = existing ? (staff ? existing.deliveryGrantVersion : submit ? existing.submitGrantVersion : existing.reviewGrantVersion) : null;
      oldActive = existing ? (staff ? existing.canManageDelivery : submit ? existing.canSubmit : existing.canReview) : false;
      oldExpiry = existing ? (staff ? existing.deliveryGrantExpiresAt : submit ? existing.submitGrantExpiresAt : existing.reviewGrantExpiresAt) : null;
      if (oldVersion !== input.expectedVersion || (input.action === "REVOKE" && !oldActive)) throw new DeliveryGrantRejectedError();
      const active = input.action === "SET", expiresAt = active ? input.expiresAt : null;
      if (existing) await tx.deliveryEvidenceMembership.update({ where: { tenantId_staffId: { tenantId: input.tenantId, staffId: input.subjectId } }, data:
        staff ? { canManageDelivery: active, deliveryGrantExpiresAt: expiresAt, deliveryGrantVersion: { increment: 1 } } :
          submit ? { canSubmit: active, submitGrantExpiresAt: expiresAt, submitGrantVersion: { increment: 1 } } :
            { canReview: active, reviewGrantExpiresAt: expiresAt, reviewGrantVersion: { increment: 1 } },
      });
      else {
        if (!active) throw new DeliveryGrantRejectedError();
        await tx.deliveryEvidenceMembership.create({ data: { tenantId: input.tenantId, staffId: input.subjectId, active: true,
          ...(staff ? { canManageDelivery: true, deliveryGrantExpiresAt: expiresAt, deliveryGrantVersion: 1 } :
            submit ? { canSubmit: true, submitGrantExpiresAt: expiresAt, submitGrantVersion: 1 } :
              { canReview: true, reviewGrantExpiresAt: expiresAt, reviewGrantVersion: 1 }) } });
      }
    } else if (input.kind === "DRIVER") {
      const [subject, existing] = await Promise.all([tx.deliveryDriver.findUnique({ where: { id: input.subjectId } }),
        tx.deliveryTenantDriver.findUnique({ where: { tenantId_driverId: { tenantId: input.tenantId, driverId: input.subjectId } } })]);
      if (!subject) throw new DeliveryGrantRejectedError();
      oldVersion = existing?.version ?? null; oldActive = existing?.active ?? false; oldExpiry = existing?.expiresAt ?? null;
      if (oldVersion !== input.expectedVersion || (input.action === "REVOKE" && !oldActive)) throw new DeliveryGrantRejectedError();
      if (existing) await tx.deliveryTenantDriver.update({ where: { tenantId_driverId: { tenantId: input.tenantId, driverId: input.subjectId } }, data: {
        active: input.action === "SET", expiresAt: input.action === "SET" ? input.expiresAt : null, version: { increment: 1 } } });
      else {
        if (input.action === "REVOKE") throw new DeliveryGrantRejectedError();
        await tx.deliveryTenantDriver.create({ data: { tenantId: input.tenantId, driverId: input.subjectId, active: true, expiresAt: input.expiresAt, version: 1 } });
      }
    } else {
      const [subject, existing] = await Promise.all([tx.deliveryPartner.findUnique({ where: { id: input.subjectId } }),
        tx.deliveryTenantPartner.findUnique({ where: { tenantId_partnerId: { tenantId: input.tenantId, partnerId: input.subjectId } } })]);
      if (!subject) throw new DeliveryGrantRejectedError();
      oldVersion = existing?.version ?? null; oldActive = existing?.active ?? false; oldExpiry = existing?.expiresAt ?? null;
      if (oldVersion !== input.expectedVersion || (input.action === "REVOKE" && !oldActive)) throw new DeliveryGrantRejectedError();
      if (existing) await tx.deliveryTenantPartner.update({ where: { tenantId_partnerId: { tenantId: input.tenantId, partnerId: input.subjectId } }, data: {
        active: input.action === "SET", expiresAt: input.action === "SET" ? input.expiresAt : null, version: { increment: 1 } } });
      else {
        if (input.action === "REVOKE") throw new DeliveryGrantRejectedError();
        await tx.deliveryTenantPartner.create({ data: { tenantId: input.tenantId, partnerId: input.subjectId, active: true, expiresAt: input.expiresAt, version: 1 } });
      }
    }
    const version = (oldVersion ?? 0) + 1;
    await tx.auditEvent.create({ data: { actorId: actor.id, entityType: "DeliveryGrant", entityId: input.subjectId,
      action: input.action === "SET" ? (oldVersion === null ? "DELIVERY_GRANT_CREATED" : "DELIVERY_GRANT_MODIFIED") : "DELIVERY_GRANT_REVOKED",
      metadata: { tenantId: input.tenantId, kind: input.kind, reasonCode: input.reasonCode, oldVersion, version, oldActive,
        oldExpiresAt: oldExpiry?.toISOString() ?? null, active: input.action === "SET", expiresAt: input.expiresAt?.toISOString() ?? null }, createdAt: now } });
    return { version, active: input.action === "SET" };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      // Retry only definitely aborted transactions; rerun authorization and version checks.
      if (isTransactionConflict(error) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new DeliveryGrantRejectedError();
}
