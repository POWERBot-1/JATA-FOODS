/**
 * Provider-independent contracts only. These data shapes are not credentials:
 * caller-constructed values must never authorize an operation. No provider,
 * session issuer, membership grantor, HTTP route or activation switch exists.
 */
export type BuyerPrincipalId = string;
export type BuyerIdentityStatus = "PENDING" | "ACTIVE" | "SUSPENDED" | "REVOKED";
export type BuyerMembershipStatus = "PENDING" | "ACTIVE" | "SUSPENDED" | "REVOKED";
export type BuyerCapability = "CATALOGUE_READ" | "CART_READ" | "CART_CHANGE";
export interface BuyerPrincipalRecord {
  readonly principalId: BuyerPrincipalId;
  readonly status: BuyerIdentityStatus;
  readonly createdAt: Date;
  readonly activatedAt: Date | null;
  readonly suspendedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly version: number;
}
export interface BuyerMembershipRecord {
  readonly tenantId: string;
  readonly buyerId: string;
  readonly principalId: BuyerPrincipalId;
  readonly status: BuyerMembershipStatus;
  readonly capabilities: readonly BuyerCapability[];
  readonly createdAt: Date;
  readonly approvedAt: Date | null;
  readonly expiresAt: Date;
  readonly suspendedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly version: number;
}
/** Trusted server implementation must validate a provider's cryptographic assertion.
 * An assertion is not itself authority to create a membership or transact. */
export interface BuyerAuthenticationProvider {
  verifyAssertion(assertion: unknown): Promise<{ issuer: string; subject: string; verifiedAt: Date; assurance: string } | null>;
}
/** Verification only; observations never create or approve a membership. */
export interface BuyerMembershipEvidenceVerifier {
  inspect(requestId: string): Promise<{ status: "SUPPORTED" | "CONFLICT" | "UNAVAILABLE"; evidenceVersionRefs: readonly string[] }>;
}
export class BuyerIdentityUnavailableError extends Error {
  constructor() { super("Buyer identity is not available"); this.name = "BuyerIdentityUnavailableError"; }
}
/** No caller-provided principal, provider, flags or injected adapters can enable this boundary. */
export async function resolveBuyerIdentity(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function authenticateBuyerIdentity(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function registerBuyerIdentity(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function approveBuyerMembership(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function suspendBuyerMembership(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function revokeBuyerMembership(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function suspendBuyerIdentity(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function revokeBuyerIdentity(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
export async function recoverBuyerIdentity(): Promise<never> { throw new BuyerIdentityUnavailableError(); }
