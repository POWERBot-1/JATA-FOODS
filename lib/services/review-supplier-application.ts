import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

type SupplierReviewAction =
  | { action: "START_REVIEW" }
  | { action: "VERIFY_FOOD_SAFETY"; evidenceRef: string; validUntil: Date }
  | { action: "APPROVE" }
  | { action: "REJECT"; reasonCode: SupplierReviewReasonCode }
  | { action: "SUSPEND"; reasonCode: SupplierReviewReasonCode };

export type SupplierReviewReasonCode =
  | "DOCUMENTS_INCOMPLETE"
  | "FOOD_SAFETY_NON_COMPLIANT"
  | "DUPLICATE_APPLICATION"
  | "FRAUD_RISK"
  | "OTHER";

export class SupplierReviewRejectedError extends Error {
  constructor(message = "Supplier review action is not authorized or the supplier state is not eligible") {
    super(message);
    this.name = "SupplierReviewRejectedError";
  }
}

export async function reviewSupplierApplication(
  db: PrismaClient,
  input: SupplierReviewAction & {
    supplierId: string;
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{ supplierId: string; status: "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "SUSPENDED" }> {
  const now = input.now ?? new Date();
  if (!input.supplierId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new SupplierReviewRejectedError("Valid supplier, active staff session and recent MFA are required");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
    const session = await tx.staffSession.findUnique({
      where: { id: input.staffSessionId },
      select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
        session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) {
      throw new SupplierReviewRejectedError();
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
      throw new SupplierReviewRejectedError();
    }

    const supplier = await tx.supplier.findUnique({
      where: { id: input.supplierId },
      select: {
        id: true,
        status: true,
        foodSafetyVerified: true,
        foodSafetyEvidenceRef: true,
        foodSafetyValidUntil: true,
      },
    });
    if (!supplier) throw new SupplierReviewRejectedError("Supplier application was not found");

    let nextStatus: "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "SUSPENDED" = "UNDER_REVIEW";
    let action = "";
    let metadata: Record<string, string> = {};

    switch (input.action) {
      case "START_REVIEW":
        if (supplier.status !== "APPLIED" && supplier.status !== "LEAD") throw new SupplierReviewRejectedError();
        nextStatus = "UNDER_REVIEW";
        action = "SUPPLIER_REVIEW_STARTED";
        break;
      case "VERIFY_FOOD_SAFETY": {
        const evidenceRef = input.evidenceRef.trim();
        if (supplier.status !== "UNDER_REVIEW" || evidenceRef.length < 8 || evidenceRef.length > 512 ||
            !/^[A-Za-z0-9/_ .-]+$/.test(evidenceRef) ||
            !(input.validUntil instanceof Date) || !Number.isFinite(input.validUntil.getTime()) ||
            input.validUntil <= now) throw new SupplierReviewRejectedError();
        action = "SUPPLIER_FOOD_SAFETY_VERIFIED";
        metadata = {
          evidenceRefHash: createHash("sha256").update(evidenceRef).digest("hex"),
          validUntil: input.validUntil.toISOString(),
        };
        break;
      }
      case "APPROVE":
        if (supplier.status !== "UNDER_REVIEW" || !supplier.foodSafetyVerified ||
            !supplier.foodSafetyEvidenceRef || !supplier.foodSafetyValidUntil ||
            supplier.foodSafetyValidUntil <= now) throw new SupplierReviewRejectedError();
        nextStatus = "APPROVED";
        action = "SUPPLIER_APPROVED";
        break;
      case "REJECT":
        if (supplier.status !== "APPLIED" && supplier.status !== "UNDER_REVIEW") throw new SupplierReviewRejectedError();
        nextStatus = "REJECTED";
        action = "SUPPLIER_REJECTED";
        metadata = { reasonCode: input.reasonCode };
        break;
      case "SUSPEND":
        if (supplier.status !== "APPROVED") throw new SupplierReviewRejectedError();
        nextStatus = "SUSPENDED";
        action = "SUPPLIER_SUSPENDED";
        metadata = { reasonCode: input.reasonCode };
        break;
    }

    if (input.action === "APPROVE" && actor.role !== "OWNER") throw new SupplierReviewRejectedError("Only OWNER may approve suppliers");

    const updateData: Prisma.SupplierUpdateInput = {
      status: nextStatus,
      reviewedAt: now,
      reviewedBy: { connect: { id: actor.id } },
    };
    if (input.action === "VERIFY_FOOD_SAFETY") {
      updateData.foodSafetyVerified = true;
      updateData.foodSafetyEvidenceRef = input.evidenceRef.trim();
      updateData.foodSafetyVerifiedAt = now;
      updateData.foodSafetyValidUntil = input.validUntil;
    }
    if (input.action === "APPROVE") {
      updateData.approvedAt = now;
      updateData.approvedBy = { connect: { id: actor.id } };
    }
    if (input.action === "REJECT") {
      updateData.rejectedAt = now;
      updateData.reviewNotes = input.reasonCode;
    }
    if (input.action === "SUSPEND") {
      updateData.suspendedAt = now;
      updateData.reviewNotes = input.reasonCode;
    }

    await tx.supplier.update({ where: { id: supplier.id }, data: updateData });
    await tx.auditEvent.create({
      data: {
        actorId: actor.id,
        action,
        entityType: "Supplier",
        entityId: supplier.id,
        metadata: {
          fromStatus: supplier.status,
          toStatus: nextStatus,
          ...metadata,
        },
        createdAt: now,
      },
    });

    return {
      supplierId: supplier.id,
      status: input.action === "VERIFY_FOOD_SAFETY" ? "UNDER_REVIEW" : nextStatus,
    };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Supplier review transaction retry limit exceeded");
}
