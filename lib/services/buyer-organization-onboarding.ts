import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";

export type BuyerOrgCapability =
  | "CATALOGUE_READ" | "CART_READ" | "CART_CHANGE" | "QUOTE_REQUEST"
  | "ORDER_SUBMIT" | "ORDER_READ" | "SITE_MANAGE" | "BUYER_MEMBER_MANAGE" | "PURCHASE_APPROVE";

const CAPABILITIES: BuyerOrgCapability[] = ["CATALOGUE_READ"];
function hasTrustedExternalIdentity(identities: readonly { issuer: string; subject: string; verifiedAt: Date }[], now: Date): boolean {
  const trustedIssuers = new Set((process.env.CUSTOMER_IDENTITY_TRUSTED_ISSUERS ?? "")
    .split(",").map(value => value.trim()).filter(Boolean));
  return trustedIssuers.size > 0 && identities.some(identity =>
    trustedIssuers.has(identity.issuer) && Boolean(identity.subject.trim()) &&
    Number.isFinite(identity.verifiedAt.getTime()) && identity.verifiedAt <= now);
}

export class BuyerOrganizationRejectedError extends Error {
  constructor(message = "Buyer organization action is not authorized or eligible") {
    super(message);
    this.name = "BuyerOrganizationRejectedError";
  }
}

export interface BuyerOrganizationProvisionResult {
  buyerId: string;
  tenantId: string;
  membershipId: string;
  status: "PENDING";
}

function normalizedText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.trim().split(" ").filter(Boolean).join(" ").slice(0, max);
}

function requestDigest(input: {
  principalId: string; legalName: string; tradingName: string | null; businessType: string; taxId: string | null;
}): string {
  return createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");
}

/**
 * Creates a pending buyer account and a zero-capability first-admin membership.
 * The target must already be an active CUSTOMER principal with a verified,
 * immutable external identity mapping. No principal, identity or session is
 * created here. Only a recent-MFA OWNER with the explicit BUYER_MEMBER_MANAGE
 * database grant can provision the pending records.
 */
export async function createPendingBuyerOrganization(
  db: PrismaClient,
  input: {
    principalId: string;
    legalName: string;
    tradingName?: string;
    businessType: string;
    taxId?: string;
    idempotencyKey: string;
    authorization: StaffAuthorization;
  },
): Promise<BuyerOrganizationProvisionResult> {
  const principalId = normalizedText(input?.principalId, 128);
  const legalName = normalizedText(input?.legalName, 160);
  const tradingName = normalizedText(input?.tradingName, 160) || null;
  const businessType = normalizedText(input?.businessType, 80);
  const taxId = normalizedText(input?.taxId, 80) || null;
  const idempotencyKey = input?.idempotencyKey ?? "";
  if (!principalId || !legalName || !businessType ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey) ||
      (input?.taxId !== undefined && typeof input.taxId !== "string") ||
      (input?.tradingName !== undefined && typeof input.tradingName !== "string")) {
    throw new BuyerOrganizationRejectedError("Valid organization details, principal and idempotency key are required");
  }
  const digest = requestDigest({ principalId, legalName, tradingName, businessType, taxId });

  const provision = async (): Promise<BuyerOrganizationProvisionResult> => db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "BUYER_MEMBER_MANAGE");
    if (actor.role !== "OWNER") throw new BuyerOrganizationRejectedError("OWNER approval is required");
    const existingKey = await tx.idempotencyRecord.findUnique({
      where: { scope_key: { scope: "buyer-organization-provision", key: idempotencyKey } },
      select: { requestHash: true, response: true },
    });
    if (existingKey) {
      if (existingKey.requestHash !== digest || !existingKey.response || typeof existingKey.response !== "object") {
        throw new BuyerOrganizationRejectedError("Idempotency key was already used for another request");
      }
      const response = existingKey.response as unknown as BuyerOrganizationProvisionResult;
      if (response.status !== "PENDING" || !response.buyerId || !response.tenantId || !response.membershipId) {
        throw new BuyerOrganizationRejectedError("Stored onboarding result is unavailable");
      }
      await assertStaffAuthorizationFresh(tx, actor);
      return response;
    }

    await tx.idempotencyRecord.create({ data: {
      scope: "buyer-organization-provision", key: idempotencyKey, requestHash: digest,
    } });

    await tx.$queryRaw`SELECT id FROM "CommercePrincipal" WHERE id = ${principalId} FOR SHARE`;
    const principal = await tx.commercePrincipal.findUnique({
      where: { id: principalId },
      select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true,
        identities: { select: { issuer: true, subject: true, verifiedAt: true }, take: 20 } },
    });
    const now = actor.checkedAt;
    if (!principal || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE" ||
        principal.revokedAt || principal.suspendedAt ||
        !hasTrustedExternalIdentity(principal.identities, now)) {
      throw new BuyerOrganizationRejectedError("An existing active customer identity is required");
    }

    const buyer = await tx.buyer.create({ data: {
      legalName, tradingName, businessType, taxId, status: "PENDING",
    }, select: { id: true } });
    const tenant = await tx.commerceTenant.create({ data: {
      buyerId: buyer.id, status: "PENDING",
    }, select: { id: true } });
    const membership = await tx.buyerMembership.create({ data: {
      tenantId: tenant.id, buyerId: buyer.id, principalId: principal.id,
      status: "PENDING", role: "BUYER_ADMIN", capabilities: [],
    }, select: { id: true } });

    const response: BuyerOrganizationProvisionResult = {
      buyerId: buyer.id, tenantId: tenant.id, membershipId: membership.id, status: "PENDING",
    };
    await tx.idempotencyRecord.update({
      where: { scope_key: { scope: "buyer-organization-provision", key: idempotencyKey } },
      data: { response: response as unknown as Prisma.InputJsonValue },
    });
    await tx.auditEvent.create({ data: {
      actorId: actor.staffUserId, action: "BUYER_ORGANIZATION_PROVISIONED_PENDING",
      entityType: "Buyer", entityId: buyer.id,
      metadata: { buyerId: buyer.id, tenantId: tenant.id, membershipId: membership.id,
        principalId: principal.id, idempotencyKey },
      createdAt: now,
    } });
    await assertStaffAuthorizationFresh(tx, actor);
    return response;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  try {
    return await provision();
  } catch (error) {
    if ((error as { code?: string })?.code !== "P2002") throw error;
    const existing = await db.idempotencyRecord.findUnique({
      where: { scope_key: { scope: "buyer-organization-provision", key: idempotencyKey } },
      select: { requestHash: true, response: true },
    });
    if (!existing || existing.requestHash !== digest || !existing.response || typeof existing.response !== "object") {
      throw new BuyerOrganizationRejectedError();
    }
    await db.$transaction(async tx => {
      const actor = await lockStaffAuthorization(tx, input.authorization, "BUYER_MEMBER_MANAGE");
      if (actor.role !== "OWNER") throw new BuyerOrganizationRejectedError("OWNER approval is required");
      await assertStaffAuthorizationFresh(tx, actor);
    });
    return existing.response as unknown as BuyerOrganizationProvisionResult;
  }
}

/** Activates a pending organization only after an explicit OWNER approval reference. */
export async function approvePendingBuyerOrganization(
  db: PrismaClient,
  input: {
    buyerId: string;
    tenantId: string;
    membershipId: string;
    approvalRef: string;
    capabilities: readonly BuyerOrgCapability[];
    authorization: StaffAuthorization;
  },
): Promise<void> {
  const buyerId = normalizedText(input?.buyerId, 128);
  const tenantId = normalizedText(input?.tenantId, 128);
  const membershipId = normalizedText(input?.membershipId, 128);
  const approvalRef = normalizedText(input?.approvalRef, 160);
  if (!buyerId || !tenantId || !membershipId || !approvalRef ||
      !Array.isArray(input?.capabilities) ||
      input.capabilities.some(capability => !CAPABILITIES.includes(capability))) {
    throw new BuyerOrganizationRejectedError("Valid approval reference and explicit capabilities are required");
  }

  await db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "BUYER_MEMBER_MANAGE");
    if (actor.role !== "OWNER") throw new BuyerOrganizationRejectedError("OWNER approval is required");
    await tx.$queryRaw`SELECT id FROM "CommerceTenant" WHERE id = ${tenantId} AND "buyerId" = ${buyerId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Buyer" WHERE id = ${buyerId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "BuyerMembership" WHERE id = ${membershipId} AND "tenantId" = ${tenantId} FOR UPDATE`;
    const [buyer, tenant, membership] = await Promise.all([
      tx.buyer.findUnique({ where: { id: buyerId }, select: { id: true, status: true } }),
      tx.commerceTenant.findUnique({ where: { id: tenantId }, select: { id: true, buyerId: true, status: true, version: true } }),
      tx.buyerMembership.findUnique({ where: { id: membershipId }, select: {
        id: true, buyerId: true, tenantId: true, principalId: true, status: true, version: true,
      } }),
    ]);
    if (!buyer || buyer.status !== "PENDING" || !tenant || tenant.buyerId !== buyer.id ||
        tenant.status !== "PENDING" || !membership || membership.buyerId !== buyer.id ||
        membership.tenantId !== tenant.id || membership.status !== "PENDING") {
      throw new BuyerOrganizationRejectedError("Buyer organization is not eligible for approval");
    }
    await tx.$queryRaw`SELECT id FROM "CommercePrincipal" WHERE id = ${membership.principalId} FOR SHARE`;
    const principal = await tx.commercePrincipal.findUnique({ where: { id: membership.principalId }, select: {
      id: true, kind: true, status: true, revokedAt: true, suspendedAt: true,
      identities: { select: { issuer: true, subject: true, verifiedAt: true }, take: 20 },
    } });
    if (!principal || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE" ||
        principal.revokedAt || principal.suspendedAt || !hasTrustedExternalIdentity(principal.identities, actor.checkedAt)) {
      throw new BuyerOrganizationRejectedError("First buyer administrator identity is no longer eligible");
    }

    const changedBuyer = await tx.buyer.updateMany({ where: { id: buyer.id, status: "PENDING" }, data: { status: "ACTIVE" } });
    const changedTenant = await tx.commerceTenant.updateMany({
      where: { id: tenant.id, buyerId: buyer.id, status: "PENDING", version: tenant.version },
      data: { status: "ACTIVE", version: { increment: 1 } },
    });
    const changedMembership = await tx.buyerMembership.updateMany({
      where: { id: membership.id, tenantId: tenant.id, buyerId: buyer.id, status: "PENDING", version: membership.version },
      data: { status: "ACTIVE", capabilities: [...new Set(input.capabilities)], approvedAt: actor.checkedAt,
        approvalRef, version: { increment: 1 } },
    });
    if (changedBuyer.count !== 1 || changedTenant.count !== 1 || changedMembership.count !== 1) {
      throw new BuyerOrganizationRejectedError("Buyer organization changed during approval");
    }
    await tx.auditEvent.create({ data: {
      actorId: actor.staffUserId, action: "BUYER_ORGANIZATION_APPROVED",
      entityType: "Buyer", entityId: buyer.id,
      metadata: { buyerId: buyer.id, tenantId: tenant.id, membershipId: membership.id,
        principalId: principal.id, approvalRef, capabilities: [...new Set(input.capabilities)] },
      createdAt: actor.checkedAt,
    } });
    await assertStaffAuthorizationFresh(tx, actor);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
