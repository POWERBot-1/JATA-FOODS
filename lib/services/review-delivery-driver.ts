import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";
import { isRecentMfaVerification } from "./staff-sessions";
import { hasDeliveryDriverScope, hasDeliveryStaffScope, isDeliveryTenantId } from "./delivery-tenant-scope";

export type DeliveryDriverReasonCode =
  | "DOCUMENTS_INCOMPLETE"
  | "INSURANCE_INVALID"
  | "LICENCE_INVALID"
  | "FOOD_HANDLING_NON_COMPLIANT"
  | "DUPLICATE_APPLICATION"
  | "FRAUD_RISK"
  | "OTHER";

type DeliveryDriverReviewAction =
  | { action: "START_REVIEW" }
  | {
      action: "VERIFY_DOCUMENTS";
      licenceEvidenceRef: string;
      licenceValidUntil: Date;
      insuranceEvidenceRef: string;
      insuranceValidUntil: Date;
      foodHandlingEvidenceRef: string;
      foodHandlingValidUntil: Date;
    }
  | { action: "APPROVE" }
  | { action: "REJECT"; reasonCode: DeliveryDriverReasonCode }
  | { action: "SUSPEND"; reasonCode: DeliveryDriverReasonCode };

export class DeliveryDriverReviewRejectedError extends Error {
  constructor(message = "Delivery driver review action is not authorized or the driver is not eligible") {
    super(message);
    this.name = "DeliveryDriverReviewRejectedError";
  }
}

export async function reviewDeliveryDriver(
  db: PrismaClient,
  input: DeliveryDriverReviewAction & {
    driverId: string;
    tenantId: string;
    actorStaffUserId: string;
    staffSessionId: string;
    mfaVerifiedAt: Date;
    now?: Date;
  },
): Promise<{ driverId: string; status: "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "SUSPENDED" }> {
  const now = input.now ?? new Date();
  if (!isDeliveryTenantId(input.tenantId) || !input.driverId.trim() || !input.actorStaffUserId.trim() || !input.staffSessionId.trim() ||
      !Number.isFinite(now.getTime()) || !isRecentMfaVerification(input.mfaVerifiedAt, now)) {
    throw new DeliveryDriverReviewRejectedError("Valid driver, active staff session and recent MFA are required");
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
          throw new DeliveryDriverReviewRejectedError();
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
            (actor.role !== "OWNER" && actor.role !== "OPERATIONS")) {
          throw new DeliveryDriverReviewRejectedError();
        }

        const driver = await tx.deliveryDriver.findUnique({
          where: { id: input.driverId },
          select: {
            id: true,
            partnerId: true,
            status: true,
            capacityKg: true,
            vehicleType: true,
            vehicleRegistration: true,
            licenceEvidenceRef: true,
            licenceValidUntil: true,
            insuranceEvidenceRef: true,
            insuranceValidUntil: true,
            foodHandlingEvidenceRef: true,
            foodHandlingValidUntil: true,
          },
        });
        if (!driver || !await hasDeliveryStaffScope(tx, input.tenantId, actor.id) ||
            !await hasDeliveryDriverScope(tx, input.tenantId, input.driverId, driver.partnerId)) throw new DeliveryDriverReviewRejectedError();

        let nextStatus: "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "SUSPENDED" = "UNDER_REVIEW";
        let auditAction = "";
        let auditMetadata: Record<string, string> = {};

        switch (input.action) {
          case "START_REVIEW":
            if (driver.status !== "APPLIED") throw new DeliveryDriverReviewRejectedError();
            auditAction = "DELIVERY_DRIVER_REVIEW_STARTED";
            break;
          case "VERIFY_DOCUMENTS": {
            const refs = [input.licenceEvidenceRef, input.insuranceEvidenceRef, input.foodHandlingEvidenceRef].map((value) => value.trim());
            if (driver.status !== "UNDER_REVIEW" ||
                refs.some((value) => value.length < 8 || value.length > 512 || !/^[A-Za-z0-9/_ .-]+$/.test(value)) ||
                !Number.isFinite(input.licenceValidUntil.getTime()) || input.licenceValidUntil <= now ||
                !Number.isFinite(input.insuranceValidUntil.getTime()) || input.insuranceValidUntil <= now ||
                !Number.isFinite(input.foodHandlingValidUntil.getTime()) || input.foodHandlingValidUntil <= now) {
              throw new DeliveryDriverReviewRejectedError("Current licence, insurance and food-handling evidence are required");
            }
            auditAction = "DELIVERY_DRIVER_DOCUMENTS_VERIFIED";
            auditMetadata = {
              licenceEvidenceHash: createHash("sha256").update(refs[0]).digest("hex"),
              insuranceEvidenceHash: createHash("sha256").update(refs[1]).digest("hex"),
              foodHandlingEvidenceHash: createHash("sha256").update(refs[2]).digest("hex"),
            };
            break;
          }
          case "APPROVE":
            if (driver.status !== "UNDER_REVIEW" ||
                !driver.licenceEvidenceRef || !driver.licenceValidUntil || driver.licenceValidUntil <= now ||
                !driver.insuranceEvidenceRef || !driver.insuranceValidUntil || driver.insuranceValidUntil <= now ||
                !driver.foodHandlingEvidenceRef || !driver.foodHandlingValidUntil || driver.foodHandlingValidUntil <= now ||
                Number(driver.capacityKg) <= 0 || !driver.vehicleType.trim() || !driver.vehicleRegistration.trim()) {
              throw new DeliveryDriverReviewRejectedError("Current identity, licence, insurance and food-handling evidence are required");
            }
            if (driver.partnerId) {
              const partner = await tx.deliveryPartner.findUnique({
                where: { id: driver.partnerId },
                select: { status: true, foodHandlingVerified: true, foodHandlingValidUntil: true },
              });
              if (!partner || partner.status !== "APPROVED" || !partner.foodHandlingVerified ||
                  !partner.foodHandlingValidUntil || partner.foodHandlingValidUntil <= now) {
                throw new DeliveryDriverReviewRejectedError("Driver's delivery partner is not approved with current food-handling evidence");
              }
            }
            nextStatus = "APPROVED";
            auditAction = "DELIVERY_DRIVER_APPROVED";
            break;
          case "REJECT":
            if (driver.status !== "APPLIED" && driver.status !== "UNDER_REVIEW") throw new DeliveryDriverReviewRejectedError();
            nextStatus = "REJECTED";
            auditAction = "DELIVERY_DRIVER_REJECTED";
            auditMetadata = { reasonCode: input.reasonCode };
            break;
          case "SUSPEND":
            if (driver.status !== "APPROVED") throw new DeliveryDriverReviewRejectedError();
            nextStatus = "SUSPENDED";
            auditAction = "DELIVERY_DRIVER_SUSPENDED";
            auditMetadata = { reasonCode: input.reasonCode };
            break;
        }

        const updateData: Prisma.DeliveryDriverUpdateInput = {
          status: nextStatus,
          reviewedAt: now,
          reviewedBy: { connect: { id: actor.id } },
        };
        if (input.action === "VERIFY_DOCUMENTS") {
          updateData.licenceEvidenceRef = input.licenceEvidenceRef.trim();
          updateData.licenceValidUntil = input.licenceValidUntil;
          updateData.insuranceEvidenceRef = input.insuranceEvidenceRef.trim();
          updateData.insuranceValidUntil = input.insuranceValidUntil;
          updateData.foodHandlingEvidenceRef = input.foodHandlingEvidenceRef.trim();
          updateData.foodHandlingValidUntil = input.foodHandlingValidUntil;
        }
        if (input.action === "APPROVE") {
          updateData.approvedAt = now;
          updateData.approvedBy = { connect: { id: actor.id } };
        }
        if (input.action === "REJECT" || input.action === "SUSPEND") {
          updateData.reviewNotes = input.reasonCode;
        }

        await tx.deliveryDriver.update({ where: { id: driver.id }, data: updateData });
        await tx.auditEvent.create({
          data: {
            actorId: actor.id,
            action: auditAction,
            entityType: "DeliveryDriver",
            entityId: driver.id,
            metadata: {
              tenantId: input.tenantId,
              fromStatus: driver.status,
              toStatus: nextStatus,
              ...auditMetadata,
            },
            createdAt: now,
          },
        });
        return { driverId: driver.id, status: nextStatus };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isDeliveryTransactionConflict(error) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Delivery driver review transaction retry limit exceeded");
}

