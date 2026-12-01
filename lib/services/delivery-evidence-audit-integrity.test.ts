import { describe, expect, it } from "vitest";
import { evidenceAuditConsistent } from "./delivery-evidence-audit-integrity";

const now = new Date("2026-11-28T12:00:00.000Z");
const evidence = { id: "proof", tenantId: "tenant", deliveryId: "delivery", submittedById: "submitter", state: "REVIEWED", reviewedById: "reviewer", referenceRevokedAt: null };
const decisions = [{ id: "decision", evidenceId: "proof", tenantId: "tenant", deliveryId: "delivery", actorId: "reviewer", action: "REVIEWED", reasonCode: null, correlationId: "correlation_123456", createdAt: now }];
const events = [
  { entityId: "proof", entityType: "DeliveryEvidence", actorId: "submitter", action: "DELIVERY_EVIDENCE_SUBMITTED", metadata: { tenantId: "tenant", deliveryId: "delivery", correlationId: "correlation_123456" }, createdAt: now },
  { entityId: "proof", entityType: "DeliveryEvidence", actorId: "reviewer", action: "DELIVERY_EVIDENCE_REVIEWED", metadata: { tenantId: "tenant", deliveryId: "delivery", correlationId: "correlation_123456", decisionId: "decision" }, createdAt: now },
];

describe("evidence audit consistency checks", () => {
  it("detects one-sided changes, deletion and context substitutions", () => {
    expect(evidenceAuditConsistent(evidence, decisions, events)).toBe(true);
    expect(evidenceAuditConsistent(evidence, decisions, [events[0]])).toBe(false);
    expect(evidenceAuditConsistent(evidence, [], events)).toBe(false);
    expect(evidenceAuditConsistent(evidence, [], [events[0]])).toBe(false);
    expect(evidenceAuditConsistent(evidence, decisions, [events[0], { ...events[1], actorId: "other" }])).toBe(false);
    expect(evidenceAuditConsistent(evidence, decisions, [events[0], { ...events[1], metadata: { ...events[1].metadata, tenantId: "other" } }])).toBe(false);
  });
});
