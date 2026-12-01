import { describe, expect, it } from "vitest";
import { AuthorityVerificationUnavailableError, isVerificationTransitionAllowed, unconfiguredBuyerAuthorityAdapters, VERIFICATION_STATES } from "./buyer-authority-verification";

describe("buyer authority verification contracts", () => {
  it("permits only explicit state transitions, never a direct upload-to-verified path", () => {
    expect(VERIFICATION_STATES).toEqual(["REQUESTED", "EVIDENCE_SUBMITTED", "UNDER_REVIEW", "VERIFIED", "REJECTED", "EXPIRED", "REVOKED"]);
    expect(isVerificationTransitionAllowed("REQUESTED", "EVIDENCE_SUBMITTED")).toBe(true);
    expect(isVerificationTransitionAllowed("EVIDENCE_SUBMITTED", "UNDER_REVIEW")).toBe(true);
    expect(isVerificationTransitionAllowed("UNDER_REVIEW", "VERIFIED")).toBe(true);
    expect(isVerificationTransitionAllowed("EVIDENCE_SUBMITTED", "VERIFIED")).toBe(false);
    expect(isVerificationTransitionAllowed("VERIFIED", "REVOKED")).toBe(true);
    expect(isVerificationTransitionAllowed("REVOKED", "VERIFIED")).toBe(false);
    expect(isVerificationTransitionAllowed("__proto__", "VERIFIED")).toBe(false);
  });
  it("all default adapters refuse requests, even for apparently complete evidence or confirmations", async () => {
    const a = unconfiguredBuyerAuthorityAdapters(), scope = { caseId: "case", buyerId: "buyer", requestVersion: 1 };
    const operations = [
      () => a.business.inspectBusiness({ scope, evidenceVersionRefs: ["document"] }),
      () => a.representative.inspectRepresentative({ scope, representativePrincipalId: "person", evidenceVersionRefs: ["document"] }),
      () => a.authority.inspectAuthority({ scope, representativePrincipalId: "person", requestedPurpose: "bootstrap", evidenceVersionRefs: ["document"] }),
      () => a.custody.submit({ scope, requesterPrincipalId: "person", bytes: Buffer.from("synthetic"), mediaType: "text/plain" }),
      () => a.custody.inspect({ scope, evidenceVersionRef: "document" }),
      () => a.custody.readForReviewer({ scope, evidenceVersionRef: "document", reviewerPrincipalId: "reviewer" }),
      () => a.reviewers.inspectEntitlement({ scope, reviewerPrincipalId: "reviewer" }),
      () => a.challenges.deliver({ scope, representativePrincipalId: "person", challengeId: "challenge", expiresAt: new Date() }),
      () => a.challenges.confirm({ scope, representativePrincipalId: "person", challengeId: "challenge", confirmation: "test" }),
    ];
    for (const operation of operations) await expect(operation()).rejects.toBeInstanceOf(AuthorityVerificationUnavailableError);
  });
});
