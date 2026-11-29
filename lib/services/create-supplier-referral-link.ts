import { createHash, randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

export class SupplierReferralLinkRejectedError extends Error {
  constructor(message = "Supplier referral link creation is not authorized") {
    super(message);
    this.name = "SupplierReferralLinkRejectedError";
  }
}

export async function createSupplierReferralLink(
  db: PrismaClient,
  input: {
    label: string;
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    maxUses?: number;
    expiresAt?: Date;
    now?: Date;
  },
): Promise<{ referralCodeId: string; token: string; expiresAt: Date; maxUses: number }> {
  const now = input.now ?? new Date();
  const label = input.label.trim().replace(/\s+/g, " ");
  const maxUses = input.maxUses ?? 100;
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
  if (label.length < 2 || label.length > 80 || !input.actorStaffUserId.trim() ||
      !input.staffSessionId.trim() || !Number.isFinite(now.getTime()) ||
      !Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10_000 ||
      !Number.isFinite(expiresAt.getTime()) || expiresAt <= now ||
      expiresAt.getTime() > now.getTime() + 365 * 24 * 60 * 60 * 1000 ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new SupplierReferralLinkRejectedError("Referral label, expiry, usage limit and recent MFA are required");
  }

  const token = randomBytes(24).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const session = await tx.staffSession.findUnique({
          where: { id: input.staffSessionId },
          select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
        });
        if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
            session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
          throw new SupplierReferralLinkRejectedError();
        }

        const actor = await tx.staffUser.findUnique({
          where: { id: input.actorStaffUserId },
          select: {
            id: true,
            status: true,
            role: true,
            mfaEnforced: true,
            mfaCredential: { select: { verifiedAt: true, enabledAt: true } },
          },
        });
        if (!actor || actor.status !== "ACTIVE" || !actor.mfaEnforced ||
            !actor.mfaCredential?.verifiedAt || !actor.mfaCredential.enabledAt ||
            input.mfaVerifiedAt < actor.mfaCredential.verifiedAt ||
            input.mfaVerifiedAt < actor.mfaCredential.enabledAt ||
            (actor.role !== "OWNER" && actor.role !== "PROCUREMENT")) {
          throw new SupplierReferralLinkRejectedError();
        }

        if (actor.role !== "OWNER" && actor.role !== "PROCUREMENT") throw new SupplierReferralLinkRejectedError();

        const referral = await tx.supplierReferralCode.create({
          data: {
            tokenHash,
            label,
            createdByStaffUserId: actor.id,
            expiresAt,
            maxUses,
          },
          select: { id: true },
        });
        await tx.auditEvent.create({
          data: {
            actorId: actor.id,
            action: "SUPPLIER_REFERRAL_LINK_CREATED",
            entityType: "SupplierReferralCode",
            entityId: referral.id,
            metadata: { label, maxUses, expiresAt: expiresAt.toISOString() },
            createdAt: now,
          },
        });
        return { referralCodeId: referral.id, token, expiresAt, maxUses };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Supplier referral link transaction retry limit exceeded");
}
