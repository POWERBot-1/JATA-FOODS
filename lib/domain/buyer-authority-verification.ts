/**
 * Contracts for a future independently reviewed verification integration.
 * A matching digest, document, delivery receipt, phone or provider response is
 * NOT an authorization to bind a buyer or grant any permission. No adapter is
 * configured here and these interfaces do not expose a bootstrap operation.
 */
export const VERIFICATION_STATES = ["REQUESTED", "EVIDENCE_SUBMITTED", "UNDER_REVIEW", "VERIFIED", "REJECTED", "EXPIRED", "REVOKED"] as const;
export type VerificationState = typeof VERIFICATION_STATES[number];
export type VerificationScope = { caseId: string; buyerId: string; requestVersion: number };
export type Provenance = { issuerId: string; method: string; observedAt: Date; expiresAt: Date; evidenceVersionRefs: readonly string[] };
export type Assessment = { scope: VerificationScope; status: "PENDING" | "SUPPORTED" | "CONFLICT" | "UNAVAILABLE"; provenance: Provenance | null };

/** Produces source observations, not approval or permission grants. */
export interface BusinessIdentityVerifier {
  inspectBusiness(input: { scope: VerificationScope; evidenceVersionRefs: readonly string[] }): Promise<Assessment>;
}
export interface RepresentativeIdentityVerifier {
  inspectRepresentative(input: { scope: VerificationScope; representativePrincipalId: string; evidenceVersionRefs: readonly string[] }): Promise<Assessment>;
}
export interface RepresentativeAuthorityVerifier {
  inspectAuthority(input: { scope: VerificationScope; representativePrincipalId: string; requestedPurpose: string; evidenceVersionRefs: readonly string[] }): Promise<Assessment>;
}

/** Version identifiers must be immutable and scoped; adapters must not expose public URLs or credentials. */
export interface AuthorityEvidenceCustody {
  submit(input: { scope: VerificationScope; requesterPrincipalId: string; bytes: Uint8Array; mediaType: string }): Promise<{ evidenceVersionRef: string }>;
  inspect(input: { scope: VerificationScope; evidenceVersionRef: string }): Promise<{ status: "QUARANTINED" | "AVAILABLE" | "REJECTED" | "REVOKED"; digest: string; sizeBytes: number; provenance: Provenance }>;
  readForReviewer(input: { scope: VerificationScope; evidenceVersionRef: string; reviewerPrincipalId: string }): Promise<Uint8Array>;
}
export interface IndependentReviewerEntitlements {
  inspectEntitlement(input: { scope: VerificationScope; reviewerPrincipalId: string }): Promise<{ status: "ACTIVE" | "REVOKED" | "EXPIRED" | "UNAVAILABLE"; version: string; expiresAt: Date }>;
}
export interface RepresentativeChallengeChannel {
  deliver(input: { scope: VerificationScope; representativePrincipalId: string; challengeId: string; expiresAt: Date }): Promise<{ deliveryId: string }>;
  confirm(input: { scope: VerificationScope; representativePrincipalId: string; challengeId: string; confirmation: string }): Promise<{ status: "CONFIRMED" | "REJECTED" | "EXPIRED"; confirmationId: string }>;
}
export type BuyerAuthorityAdapters = { business: BusinessIdentityVerifier; representative: RepresentativeIdentityVerifier;
  authority: RepresentativeAuthorityVerifier; custody: AuthorityEvidenceCustody; reviewers: IndependentReviewerEntitlements; challenges: RepresentativeChallengeChannel };

export class AuthorityVerificationUnavailableError extends Error {
  constructor() { super("Authority verification is not configured"); this.name = "AuthorityVerificationUnavailableError"; }
}
/** Always fail closed. Supplying a feature flag or a caller-supplied hash cannot enable it. */
export function unconfiguredBuyerAuthorityAdapters(): BuyerAuthorityAdapters {
  const unavailable = async (): Promise<never> => { throw new AuthorityVerificationUnavailableError(); };
  return { business: { inspectBusiness: unavailable }, representative: { inspectRepresentative: unavailable },
    authority: { inspectAuthority: unavailable }, custody: { submit: unavailable, inspect: unavailable, readForReviewer: unavailable },
    reviewers: { inspectEntitlement: unavailable }, challenges: { deliver: unavailable, confirm: unavailable } };
}

// This checks only transition shape, not authority. It must never be used by
// itself to grant access; callers must authenticate actors and enforce decisions
// and audit atomically with persistence, expiry and revocation checks.
const transitions: Record<VerificationState, readonly VerificationState[]> = {
  REQUESTED: ["EVIDENCE_SUBMITTED", "REJECTED", "EXPIRED", "REVOKED"],
  EVIDENCE_SUBMITTED: ["UNDER_REVIEW", "REJECTED", "EXPIRED", "REVOKED"],
  UNDER_REVIEW: ["VERIFIED", "REJECTED", "EXPIRED", "REVOKED"],
  VERIFIED: ["EXPIRED", "REVOKED"], REJECTED: [], EXPIRED: [], REVOKED: [],
};
export function isVerificationTransitionAllowed(from: unknown, to: unknown): boolean {
  return typeof from === "string" && typeof to === "string" && Object.hasOwn(transitions, from) &&
    transitions[from as VerificationState].includes(to as VerificationState);
}
