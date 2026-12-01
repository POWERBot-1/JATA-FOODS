import { createHash } from "node:crypto";
import { isTransactionConflict } from "./transaction-conflict";
import { Prisma, PrismaClient, type SupplierAcquisitionSource } from "@/generated/prisma/client";

export interface SubmitSupplierApplicationInput {
  legalName: string;
  contactName?: string;
  businessDescription?: string;
  tradingName?: string;
  supplierType: string;
  productCategories: string[];
  phoneE164: string;
  email?: string;
  county: string;
  locality: string;
  acquisitionSource: SupplierAcquisitionSource;
  acquisitionRef?: string;
  referralCodeId?: string;
  idempotencyKey: string;
  now?: Date;
}

export interface SubmittedSupplierApplication {
  supplierId: string;
  status: "APPLIED";
  replayed: boolean;
}

export class SupplierApplicationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupplierApplicationValidationError";
  }
}

export class SupplierApplicationConflictError extends Error {
  constructor(message = "Supplier application conflicts with an existing record") {
    super(message);
    this.name = "SupplierApplicationConflictError";
  }
}

function cleanRequired(value: string, field: string, maxLength: number): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > maxLength) {
    throw new SupplierApplicationValidationError(`${field} is required and must be at most ${maxLength} characters`);
  }
  return normalized;
}

function parseStoredResponse(value: Prisma.JsonValue): SubmittedSupplierApplication {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored supplier application response is invalid");
  }
  const row = value as Record<string, Prisma.JsonValue>;
  if (typeof row.supplierId !== "string" || row.status !== "APPLIED") {
    throw new Error("Stored supplier application response is invalid");
  }
  return { supplierId: row.supplierId, status: "APPLIED", replayed: true };
}

export async function submitSupplierApplication(
  db: PrismaClient,
  input: SubmitSupplierApplicationInput,
): Promise<SubmittedSupplierApplication> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new SupplierApplicationValidationError("Valid submission timestamp is required");

  const legalName = cleanRequired(input.legalName, "legalName", 160);
  const applicantContactName = input.contactName ? cleanRequired(input.contactName, "contactName", 120) : null;
  const businessDescription = input.businessDescription?.trim().replace(/\\s+/g, " ") || null;
  if (businessDescription && businessDescription.length > 2000) {
    throw new SupplierApplicationValidationError("businessDescription must be at most 2000 characters");
  }
  const tradingName = input.tradingName ? cleanRequired(input.tradingName, "tradingName", 160) : null;
  const supplierType = cleanRequired(input.supplierType, "supplierType", 64);
  if (!Array.isArray(input.productCategories) || input.productCategories.length === 0 || input.productCategories.length > 20) {
    throw new SupplierApplicationValidationError("At least one product category is required, up to 20");
  }
  const productCategories = [...new Map(input.productCategories.map((value) => {
    if (typeof value !== "string") throw new SupplierApplicationValidationError("Product categories must be text");
    const category = cleanRequired(value, "productCategory", 64);
    return [category.toLocaleLowerCase(), category] as const;
  })).values()];
  const phoneE164 = input.phoneE164.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(phoneE164)) throw new SupplierApplicationValidationError("phoneE164 must be E.164 formatted");
  const email = input.email?.trim().toLowerCase() || null;
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new SupplierApplicationValidationError("email is invalid");
  }
  const county = cleanRequired(input.county, "county", 100);
  const locality = cleanRequired(input.locality, "locality", 100);
  const acquisitionRef = input.acquisitionRef ? cleanRequired(input.acquisitionRef, "acquisitionRef", 120) : null;
  const allowedSources: SupplierAcquisitionSource[] = ["WEBSITE", "REFERRAL", "PROCUREMENT_OUTREACH", "PARTNER", "IMPORT", "MANUAL"];
  if (!allowedSources.includes(input.acquisitionSource)) {
    throw new SupplierApplicationValidationError("acquisitionSource is invalid");
  }
  if ((input.acquisitionSource === "REFERRAL") !== Boolean(input.referralCodeId) ||
      (input.referralCodeId && input.referralCodeId.length > 128)) {
    throw new SupplierApplicationValidationError("Referral applications require a valid referral code");
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey)) {
    throw new SupplierApplicationValidationError("A valid idempotency key is required");
  }

  const canonical = {
    legalName, applicantContactName, businessDescription, tradingName, supplierType, productCategories, phoneE164, email, county, locality,
    acquisitionSource: input.acquisitionSource, acquisitionRef, referralCodeId: input.referralCodeId ?? null,
  };
  const requestHash = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  const scope = "supplier.application";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const previous = await tx.idempotencyRecord.findUnique({
          where: { scope_key: { scope, key: input.idempotencyKey } },
        });
        if (previous) {
          if (previous.requestHash !== requestHash || !previous.response) {
            throw new SupplierApplicationConflictError("Idempotency key was already used for a different supplier application");
          }
          return parseStoredResponse(previous.response);
        }

        if (input.referralCodeId) {
          const referral = await tx.supplierReferralCode.findUnique({
            where: { id: input.referralCodeId },
            select: { id: true, expiresAt: true, maxUses: true, useCount: true },
          });
          if (!referral || referral.expiresAt <= now ||
              (referral.maxUses !== null && referral.useCount >= referral.maxUses)) {
            throw new SupplierApplicationConflictError("Referral link is expired or has reached its use limit");
          }
          const consumed = await tx.supplierReferralCode.updateMany({
            where: { id: referral.id, useCount: referral.useCount, expiresAt: { gt: now } },
            data: { useCount: { increment: 1 } },
          });
          if (consumed.count !== 1) throw new SupplierApplicationConflictError("Referral link use limit changed; retry with a fresh link");
        }

        const existingSupplier = await tx.supplier.findUnique({
          where: { phoneE164 },
          select: { id: true, status: true },
        });
        if (existingSupplier) throw new SupplierApplicationConflictError();

        const supplier = await tx.supplier.create({
          data: {
            legalName,
            applicantContactName,
            businessDescription,
            tradingName,
            supplierType,
            productCategories,
            phoneE164,
            email,
            county,
            locality,
            status: "APPLIED",
            acquisitionSource: input.acquisitionSource,
            acquisitionRef: input.referralCodeId ?? acquisitionRef,
            referralCodeId: input.referralCodeId ?? null,
            appliedAt: now,
            foodSafetyVerified: false,
          },
          select: { id: true },
        });

        const response: SubmittedSupplierApplication = {
          supplierId: supplier.id,
          status: "APPLIED",
          replayed: false,
        };
        await tx.idempotencyRecord.create({
          data: {
            scope,
            key: input.idempotencyKey,
            requestHash,
            response: { supplierId: supplier.id, status: "APPLIED" },
          },
        });
        await tx.auditEvent.create({
          data: {
            action: "SUPPLIER_APPLICATION_SUBMITTED",
            entityType: "Supplier",
            entityId: supplier.id,
            metadata: {
              acquisitionSource: input.acquisitionSource,
              county,
              locality,
              productCategoryCount: productCategories.length,
            },
            createdAt: now,
          },
        });
        return response;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isTransactionConflict(error) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        continue;
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const replay = await db.idempotencyRecord.findUnique({
          where: { scope_key: { scope, key: input.idempotencyKey } },
        });
        if (replay?.requestHash === requestHash && replay.response) return parseStoredResponse(replay.response);
        throw new SupplierApplicationConflictError();
      }
      throw error;
    }
  }
  throw new Error("Supplier application could not be saved after transaction retries");
}
