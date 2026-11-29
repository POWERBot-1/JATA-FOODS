import { createHash, randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";

export interface CreateSupplierReferralInput {
  label: string;
  expiresAt: Date;
  maxUses?: number;
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
  now?: Date;
}

export interface CreatedSupplierReferral {
  referralUrlToken: string;
  referralCodeId: string;
  label: string;
  expiresAt: Date;
  maxUses: number | null;
}

export class SupplierReferralAuthorizationError extends Error {
  constructor() {
    super("Referral-code creation requires active OWNER/PROCUREMENT session with recent MFA");
    this.name = "SupplierReferralAuthorizationError";
  }
}

export async function createSupplierReferralCode(
  db: PrismaClient,
  input: CreateSupplierReferralInput,
): Promise<CreatedSupplierReferral> {
  const now = input.now ?? new Date();
  const label = input.label.trim().replace(/\s+/g, " ");
  if (!label || label.length > 80 || !Number.isFinite(now.getTime()) ||
      !Number.isFinite(input.expiresAt.getTime()) || input.expiresAt <= now ||
      (input.maxUses !== undefined && (!Number.isInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 10000)) ||
      !isRecentMfa(input.mfaVerifiedAt, now)) throw new SupplierReferralAuthorizationError();

  const token = randomBytes(24).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const maxUses = input.maxUses ?? null;

  const referralCode = await db.$transaction(async (tx) => {
    const session = await tx.staffSession.findUnique({
      where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new SupplierReferralAuthorizationError();
    }
    const actor = await tx.staffUser.findUnique({
      where: { id: input.actorStaffUserId },
      select: { id: true, status: true, role: true, mfaEnforced: true, mfaCredential: { select: { verifiedAt: true, enabledAt: true } } },
    });
    if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced || !actor.mfaCredential?.verifiedAt ||
        !actor.mfaCredential.enabledAt || input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
        input.mfaVerifiedAt < actor.mfaCredential.enabledAt ||
        (actor.role !== "OWNER" && actor.role !== "PROCUREMENT")) {
      throw new SupplierReferralAuthorizationError();
    }
    const created = await tx.supplierReferralCode.create({
      data: { tokenHash, label, createdByStaffUserId: actor.id, expiresAt: input.expiresAt, maxUses },
      select: { id: true, label: true, expiresAt: true, maxUses: true },
    });
    await tx.auditEvent.create({
      data: {
        actorId: actor.id,
        action: "SUPPLIER_REFERRAL_CODE_CREATED",
        entityType: "SupplierReferralCode",
        entityId: created.id,
        metadata: { label: created.label, expiresAt: created.expiresAt.toISOString(), maxUses: created.maxUses },
        createdAt: now,
      },
    });
    return created;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  return {
    referralUrlToken: token,
    referralCodeId: referralCode.id,
    label: referralCode.label,
    expiresAt: referralCode.expiresAt,
    maxUses: referralCode.maxUses,
  };
}

function isRecentMfa(verifiedAt: Date, now: Date): boolean {
  return Number.isFinite(verifiedAt.getTime()) && verifiedAt <= now &&
    now.getTime() - verifiedAt.getTime() <= 5 * 60 * 1000;
}
