import { PrismaClient } from "@/generated/prisma/client";
import { hashSessionToken, isRecentMfaVerification } from "./staff-sessions";

export type ProcurementCapabilityGrantAction = "GRANT" | "REVOKE";
export type ProcurementCapabilityGrantReason =
  | "ROLE_ASSIGNMENT" | "ACCESS_REVIEW" | "ACCESS_REMOVAL" | "OTHER";

export interface ProcurementCapabilityGrantInput {
  sessionToken: string;
  sessionId: string;
  actorStaffUserId: string;
  actorCommerceVersion: number;
  targetStaffUserId: string;
  action: ProcurementCapabilityGrantAction;
  expectedVersion: number;
  reasonCode: ProcurementCapabilityGrantReason;
  now?: Date;
}

export class ProcurementCapabilityGrantRejectedError extends Error {
  constructor() {
    super("Procurement capability grant is not authorized or the target has changed");
    this.name = "ProcurementCapabilityGrantRejectedError";
  }
}

const CAPABILITY = "PROCUREMENT_REVIEW";

function isSerializationConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2034");
}

/**
 * Owner-only mutation of the existing StaffUser.commerceCapabilities allowlist.
 * The initial owner is identified by the one-time OwnerBootstrapState record,
 * not by a caller-supplied role claim. Session, owner, MFA, and target rows are
 * locked in the same serializable transaction as the grant and audit event.
 */
export async function changeProcurementReviewCapability(
  db: PrismaClient,
  input: ProcurementCapabilityGrantInput,
): Promise<{ targetStaffUserId: string; capability: typeof CAPABILITY; action: ProcurementCapabilityGrantAction;
  commerceVersion: number; changed: boolean }> {
  if (!input || !/^[A-Za-z0-9_-]{43}$/.test(input.sessionToken ?? "") ||
      !input.sessionId || !input.actorStaffUserId || !input.targetStaffUserId ||
      input.actorStaffUserId === input.targetStaffUserId ||
      !Number.isSafeInteger(input.actorCommerceVersion) || input.actorCommerceVersion < 0 ||
      !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 ||
      !["GRANT", "REVOKE"].includes(input.action) ||
      !["ROLE_ASSIGNMENT", "ACCESS_REVIEW", "ACCESS_REMOVAL", "OTHER"].includes(input.reasonCode) ||
      !Number.isFinite((input.now ?? new Date()).getTime())) {
    throw new ProcurementCapabilityGrantRejectedError();
  }

  try {
    return await db.$transaction(async (tx) => {
      const [session] = await tx.$queryRaw<Array<{
        id: string; staffUserId: string; mfaVerifiedAt: Date; expiresAt: Date; revokedAt: Date | null;
      }>>`
        SELECT id, "staffUserId", "mfaVerifiedAt", "expiresAt", "revokedAt"
        FROM "StaffSession"
        WHERE "tokenHash" = ${hashSessionToken(input.sessionToken)}
        FOR SHARE
      `;
      const [clock] = await tx.$queryRaw<Array<{ now: Date }>>\`SELECT clock_timestamp() AS "now"\`;
      const now = clock?.now;
      if (!now || !(now instanceof Date) || !Number.isFinite(now.getTime()) ||
          !session || session.id !== input.sessionId || session.staffUserId !== input.actorStaffUserId ||
          session.revokedAt || session.expiresAt <= now || !isRecentMfaVerification(session.mfaVerifiedAt, now)) {
        throw new ProcurementCapabilityGrantRejectedError();
      }

      const [owner] = await tx.$queryRaw<Array<{
        id: string; status: string; role: string; commerceVersion: number; mfaEnforced: boolean;
      }>>`
        SELECT s.id, s.status::text AS status, s.role::text AS role,
          s."commerceVersion", s."mfaEnforced"
        FROM "StaffUser" s
        JOIN "OwnerBootstrapState" o ON o."ownerUserId" = s.id
        WHERE o.id = 'initial-owner' AND s.id = ${input.actorStaffUserId}
        FOR SHARE OF s
      `;
      const [credential] = await tx.$queryRaw<Array<{ verifiedAt: Date | null; enabledAt: Date | null }>>`
        SELECT "verifiedAt", "enabledAt"
        FROM "StaffMfaCredential"
        WHERE "staffUserId" = ${input.actorStaffUserId}
        FOR SHARE
      `;
      if (!owner || owner.status !== "ACTIVE" || owner.role !== "OWNER" || !owner.mfaEnforced ||
          owner.commerceVersion !== input.actorCommerceVersion ||
          !credential?.verifiedAt || !credential.enabledAt ||
          session.mfaVerifiedAt < credential.verifiedAt || session.mfaVerifiedAt < credential.enabledAt) {
        throw new ProcurementCapabilityGrantRejectedError();
      }

      const [target] = await tx.$queryRaw<Array<{
        id: string; role: string; status: string; commerceVersion: number; mfaEnforced: boolean; capabilities: string[];
      }>>`
        SELECT id, role::text AS role, status::text AS status, "commerceVersion", "mfaEnforced",
          ARRAY(SELECT p::text FROM unnest("commerceCapabilities") p) AS capabilities
        FROM "StaffUser"
        WHERE id = ${input.targetStaffUserId}
        FOR UPDATE
      `;
      if (!target || target.id === input.actorStaffUserId || target.role !== "PROCUREMENT" ||
          target.status !== "ACTIVE" || !target.mfaEnforced || target.commerceVersion !== input.expectedVersion) {
        throw new ProcurementCapabilityGrantRejectedError();
      }

      const current = target.capabilities ?? [];
      const hasCapability = current.includes(CAPABILITY);
      const shouldHaveCapability = input.action === "GRANT";
      if (hasCapability === shouldHaveCapability) {
        return { targetStaffUserId: target.id, capability: CAPABILITY, action: input.action,
          commerceVersion: target.commerceVersion, changed: false };
      }

      const nextCapabilities = shouldHaveCapability
        ? [...current, CAPABILITY]
        : current.filter((value) => value !== CAPABILITY);
      const updated = await tx.staffUser.updateMany({
        where: { id: target.id, role: "PROCUREMENT", status: "ACTIVE", commerceVersion: input.expectedVersion },
        data: {
          commerceCapabilities: { set: nextCapabilities as never },
          commerceVersion: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw new ProcurementCapabilityGrantRejectedError();

      const nextVersion = target.commerceVersion + 1;
      await tx.auditEvent.create({
        data: {
          actorId: owner.id,
          action: input.action === "GRANT" ? "STAFF_PROCUREMENT_REVIEW_GRANTED" : "STAFF_PROCUREMENT_REVIEW_REVOKED",
          entityType: "StaffUser",
          entityId: target.id,
          metadata: {
            capability: CAPABILITY,
            action: input.action,
            reasonCode: input.reasonCode,
            actorSessionId: session.id,
            mfaVerifiedAt: session.mfaVerifiedAt.toISOString(),
            previousCommerceVersion: target.commerceVersion,
            commerceVersion: nextVersion,
          },
          createdAt: now,
        },
      });

      return { targetStaffUserId: target.id, capability: CAPABILITY, action: input.action,
        commerceVersion: nextVersion, changed: true };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error instanceof ProcurementCapabilityGrantRejectedError) throw error;
    if (isSerializationConflict(error)) throw new ProcurementCapabilityGrantRejectedError();
    throw error;
  }
}
