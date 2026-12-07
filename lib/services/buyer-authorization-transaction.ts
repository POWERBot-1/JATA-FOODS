import { Prisma } from "@/generated/prisma/client";
import { hashCommerceSessionToken, isCommerceSessionToken } from "./commerce-session-crypto";
import { BUYER_CAPABILITIES, type BuyerAuthorization, type BuyerAuthorizationContext, type BuyerCapability } from "./buyer-authorization";
import { CustomerStepUpRequiredError, isCustomerStepUpFresh } from "./customer-step-up";

/** No caller-provided role, principal, tenant or cached capability grants authority. */
export class BuyerAuthorizationRejectedError extends Error {
  constructor() { super("Buyer capability is not authorized"); this.name = "BuyerAuthorizationRejectedError"; }
}

type Session = { id: string; principalId: string; authenticatedAt: Date; expiresAt: Date; revokedAt: Date | null; rotatedAt: Date | null };
type Principal = { id: string; kind: string; status: string; version: number; revokedAt: Date | null; suspendedAt: Date | null };
type Tenant = { id: string; buyerId: string; status: string; version: number; buyerStatus: string };
type Membership = { id: string; tenantId: string; buyerId: string; principalId: string; status: string;
  role: BuyerAuthorizationContext["membershipRole"]; capabilities: string[]; version: number;
  approvedAt: Date | null; approvalRef: string | null; expiresAt: Date | null; revokedAt: Date | null; suspendedAt: Date | null };

export type LockedCustomer = { session: Session; principal: Principal; checkedAt: Date };
export type LockedBuyer = LockedCustomer & { tenant: Tenant; membership: Membership; context: BuyerAuthorizationContext };
export type LockedBuyerPrincipal = {
  principal: Principal;
  tenant: Tenant;
  membership: Membership;
  context: BuyerAuthorizationContext;
  checkedAt: Date;
};

async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!row || !(row.now instanceof Date) || !Number.isFinite(row.now.getTime())) throw new BuyerAuthorizationRejectedError();
  return row.now;
}

/**
 * Lock in a consistent order: session, principal, tenant/buyer, membership.
 * FOR SHARE conflicts with updates/deletes and holds revocation until commit.
 * The token is hashed locally and never returned or written to an audit event.
 */
export async function lockCustomerSession(tx: Prisma.TransactionClient, token: string): Promise<LockedCustomer> {
  if (!isCommerceSessionToken(token)) throw new BuyerAuthorizationRejectedError();
  const hash = hashCommerceSessionToken(token);
  const [session] = await tx.$queryRaw<Session[]>`
    SELECT id, "principalId", "authenticatedAt", "expiresAt", "revokedAt", "rotatedAt"
    FROM "CommerceSession" WHERE "tokenHash" = ${hash} FOR SHARE`;
  if (!session) throw new BuyerAuthorizationRejectedError();
  const [principal] = await tx.$queryRaw<Principal[]>`
    SELECT id, kind::text AS kind, status::text AS status, version, "revokedAt", "suspendedAt"
    FROM "CommercePrincipal" WHERE id = ${session.principalId} FOR SHARE`;
  const checkedAt = await databaseNow(tx);
  if (!principal || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt ||
      session.revokedAt || session.rotatedAt || session.authenticatedAt > checkedAt || session.expiresAt <= checkedAt) {
    throw new BuyerAuthorizationRejectedError();
  }
  return { session, principal, checkedAt };
}

export async function lockBuyerTenant(tx: Prisma.TransactionClient, tenantId: string): Promise<Tenant> {
  if (!tenantId || tenantId.length > 128) throw new BuyerAuthorizationRejectedError();
  const [tenant] = await tx.$queryRaw<Tenant[]>`
    SELECT t.id, t."buyerId", t.status::text AS status, t.version, b.status::text AS "buyerStatus"
    FROM "CommerceTenant" t JOIN "Buyer" b ON b.id = t."buyerId"
    WHERE t.id = ${tenantId} FOR SHARE OF t, b`;
  if (!tenant || tenant.status !== "ACTIVE" || tenant.buyerStatus !== "ACTIVE") throw new BuyerAuthorizationRejectedError();
  return tenant;
}

async function lockBuyerMembership(
  tx: Prisma.TransactionClient,
  principal: Principal,
  tenant: Tenant,
  capability?: BuyerCapability,
): Promise<{ membership: Membership; context: BuyerAuthorizationContext; checkedAt: Date }> {
  const [membership] = await tx.$queryRaw<Membership[]>`
    SELECT id, "tenantId", "buyerId", "principalId", status::text AS status, role::text AS role,
      ARRAY(SELECT c::text FROM unnest(capabilities) c) AS capabilities, version,
      "approvedAt", "approvalRef", "expiresAt", "revokedAt", "suspendedAt"
    FROM "BuyerMembership"
    WHERE "tenantId" = ${tenant.id} AND "buyerId" = ${tenant.buyerId}
      AND "principalId" = ${principal.id} FOR SHARE`;
  const checkedAt = await databaseNow(tx);
  if (!membership || membership.status !== "ACTIVE" || !membership.approvedAt || membership.approvedAt > checkedAt || !membership.approvalRef?.trim() ||
      membership.revokedAt || membership.suspendedAt || (membership.expiresAt && membership.expiresAt <= checkedAt) ||
      (capability && (!BUYER_CAPABILITIES.includes(capability) || !membership.capabilities.includes(capability)))) {
    throw new BuyerAuthorizationRejectedError();
  }
  const context: BuyerAuthorizationContext = {
    sessionId: `principal:${principal.id}`,
    principalId: principal.id,
    principalKind: "CUSTOMER",
    principalStatus: "ACTIVE",
    principalVersion: principal.version,
    tenantId: tenant.id,
    tenantStatus: "ACTIVE",
    tenantVersion: tenant.version,
    membershipId: membership.id,
    membershipTenantId: tenant.id,
    membershipPrincipalId: principal.id,
    membershipStatus: "ACTIVE",
    membershipRole: membership.role,
    membershipVersion: membership.version,
    capabilities: membership.capabilities,
    membershipExpiresAt: membership.expiresAt,
  };
  return { membership, context, checkedAt };
}

/** A snapshot can select a scope, never grant it. All grant data is read again. */
export async function lockBuyerAuthorization(
  tx: Prisma.TransactionClient,
  token: string,
  tenantId: string,
  expected?: BuyerAuthorizationContext,
  capability?: BuyerCapability,
): Promise<LockedBuyer> {
  const customer = await lockCustomerSession(tx, token);
  const tenant = await lockBuyerTenant(tx, tenantId);
  const { membership, context, checkedAt } = await lockBuyerMembership(tx, customer.principal, tenant, capability);
  if (expected && (expected.sessionId !== customer.session.id || expected.principalId !== customer.principal.id ||
      expected.tenantId !== tenant.id || expected.membershipId !== membership.id ||
      expected.principalVersion !== customer.principal.version || expected.tenantVersion !== tenant.version ||
      expected.membershipVersion !== membership.version)) throw new BuyerAuthorizationRejectedError();
  const locked = { ...customer, tenant, membership, context: { ...context, sessionId: customer.session.id }, checkedAt };
  await assertBuyerAuthorizationFresh(tx, locked);
  return locked;
}

/**
 * Lock a verified non-session channel principal (for example, a WhatsApp
 * identity proven by a signed inbound link) to the SAME tenant and membership
 * records used by a website bearer session. No phone number, contact row,
 * caller-supplied role or capability grants authority.
 */
export async function lockBuyerPrincipalAuthorization(
  tx: Prisma.TransactionClient,
  principalId: string,
  tenantId: string,
  capability?: BuyerCapability,
): Promise<LockedBuyerPrincipal> {
  if (!principalId?.trim() || principalId.length > 128) throw new BuyerAuthorizationRejectedError();
  const [principal] = await tx.$queryRaw<Principal[]>`
    SELECT id, kind::text AS kind, status::text AS status, version, "revokedAt", "suspendedAt"
    FROM "CommercePrincipal" WHERE id = ${principalId} FOR SHARE`;
  const tenant = await lockBuyerTenant(tx, tenantId);
  if (!principal || principal.kind !== "CUSTOMER" || principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt) {
    throw new BuyerAuthorizationRejectedError();
  }
  const { membership, context, checkedAt } = await lockBuyerMembership(tx, principal, tenant, capability);
  const locked = { principal, tenant, membership, context, checkedAt };
  await assertBuyerPrincipalAuthorizationFresh(tx, locked);
  return locked;
}

/** Check time again immediately before returning from the protected transaction. */
export async function assertBuyerAuthorizationFresh(tx: Prisma.TransactionClient, locked: LockedCustomer | LockedBuyer): Promise<Date> {
  const now = await databaseNow(tx);
  if (locked.session.expiresAt <= now || locked.session.authenticatedAt > now ||
      ("membership" in locked && locked.membership.expiresAt && locked.membership.expiresAt <= now)) {
    throw new BuyerAuthorizationRejectedError();
  }
  return now;
}

/** Require an actually reauthenticated session while its row lock is held. */
export async function requireBuyerStepUp(tx: Prisma.TransactionClient, locked: LockedBuyer): Promise<Date> {
  const now = await databaseNow(tx);
  if (!isCustomerStepUpFresh(locked.session.authenticatedAt, now)) throw new CustomerStepUpRequiredError();
  return now;
}

export async function assertBuyerPrincipalAuthorizationFresh(
  tx: Prisma.TransactionClient,
  locked: LockedBuyerPrincipal,
): Promise<Date> {
  const now = await databaseNow(tx);
  if (locked.principal.revokedAt || locked.principal.suspendedAt ||
      (locked.membership.expiresAt && locked.membership.expiresAt <= now)) {
    throw new BuyerAuthorizationRejectedError();
  }
  return now;
}

export async function requireLockedBuyer(
  tx: Prisma.TransactionClient,
  authorization: BuyerAuthorization,
  tenantId: string,
  capability: BuyerCapability,
): Promise<LockedBuyer> {
  if (!authorization || !authorization.context || authorization.context.tenantId !== tenantId) throw new BuyerAuthorizationRejectedError();
  return lockBuyerAuthorization(tx, authorization.sessionToken, tenantId, authorization.context, capability);
}
