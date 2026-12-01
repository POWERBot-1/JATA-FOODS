export const BUYER_CAPABILITIES = [
  "CATALOGUE_READ",
  "CART_READ",
  "CART_CHANGE",
  "QUOTE_REQUEST",
  "ORDER_SUBMIT",
  "ORDER_READ",
  "SITE_MANAGE",
  "BUYER_MEMBER_MANAGE",
  "PURCHASE_APPROVE",
] as const;

export type BuyerCapability = (typeof BUYER_CAPABILITIES)[number];
export type BuyerMembershipRole = "BUYER_ADMIN" | "BUYER_BUYER" | "BUYER_APPROVER";

export interface BuyerAuthorizationContext {
  principalId: string;
  principalKind: "CUSTOMER" | "SUPPLIER" | "DELIVERY";
  principalStatus: "PENDING" | "ACTIVE" | "SUSPENDED" | "REVOKED";
  tenantId: string;
  tenantStatus: "PENDING" | "ACTIVE" | "SUSPENDED" | "CLOSED";
  membershipId: string;
  membershipTenantId: string;
  membershipPrincipalId: string;
  membershipStatus: "PENDING" | "ACTIVE" | "SUSPENDED" | "REVOKED";
  membershipRole: BuyerMembershipRole;
  capabilities: readonly string[];
  membershipExpiresAt: Date | null;
  /** Versioned, non-authoritative hints. Sensitive operations re-read under locks. */
  membershipVersion: number;
  tenantVersion: number;
  principalVersion: number;
  sessionId: string;
}

/** Keep the bearer out of logs, persistent records and client-controlled role claims. */
export interface BuyerAuthorization {
  sessionToken: string;
  context: BuyerAuthorizationContext;
}

/**
 * Advisory decision on a snapshot, not authority for reads or mutations.
 * Sensitive services must reauthenticate and lock/revalidate database state in
 * the same transaction. Role labels never imply capabilities.
 */
export function canBuyerPerform(
  context: BuyerAuthorizationContext | null | undefined,
  capability: BuyerCapability,
  now = new Date(),
): boolean {
  if (!Number.isFinite(now.getTime()) || !context || !context.principalId || !context.tenantId || !context.membershipId) return false;
  if (context.principalKind !== "CUSTOMER" || context.principalStatus !== "ACTIVE") return false;
  if (context.tenantStatus !== "ACTIVE" || context.membershipStatus !== "ACTIVE") return false;
  if (context.membershipTenantId !== context.tenantId ||
      context.membershipPrincipalId !== context.principalId) return false;
  if (context.membershipExpiresAt &&
      (!Number.isFinite(context.membershipExpiresAt.getTime()) || context.membershipExpiresAt <= now)) return false;
  if (!BUYER_CAPABILITIES.includes(capability)) return false;
  return context.capabilities.includes(capability);
}

export function requireBuyerCapability(
  context: BuyerAuthorizationContext | null | undefined,
  capability: BuyerCapability,
  now = new Date(),
): void {
  if (!canBuyerPerform(context, capability, now)) {
    throw new Error("Buyer capability is not authorized");
  }
}
