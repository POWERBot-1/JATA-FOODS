type Evidence = { id: string; tenantId: string; deliveryId: string; submittedById: string; state: string; reviewedById: string | null; referenceRevokedAt: Date | null };
type Decision = { id: string; evidenceId: string; tenantId: string; deliveryId: string; actorId: string; action: string; reasonCode: string | null; correlationId: string; createdAt: Date };
type Event = { entityId: string; entityType: string; actorId: string | null; action: string; metadata: unknown; createdAt: Date };

// Detects one-sided changes or missing expected decision records. This is not a
// cryptographic ledger: a database owner can alter both sides or erase history.
export function evidenceAuditConsistent(evidence: Evidence, decisions: Decision[], events: Event[]): boolean {
  const meta = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const common = (event: Event) => {
    const m = meta(event.metadata);
    return event.entityId === evidence.id && event.entityType === "DeliveryEvidence" && m?.tenantId === evidence.tenantId &&
      m.deliveryId === evidence.deliveryId && typeof m.correlationId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(m.correlationId);
  };
  const submitted = events.filter((e) => e.action === "DELIVERY_EVIDENCE_SUBMITTED");
  if (submitted.length !== 1 || !common(submitted[0]) || submitted[0].actorId !== evidence.submittedById) return false;
  const decisionEvents = events.filter((e) => ["DELIVERY_EVIDENCE_REVIEWED", "DELIVERY_EVIDENCE_REJECTED", "DELIVERY_EVIDENCE_INTEGRITY_VERIFIED", "DELIVERY_EVIDENCE_REFERENCE_REVOKED"].includes(e.action));
  if (decisionEvents.length !== decisions.length) return false;
  for (const decision of decisions) {
    if (decision.evidenceId !== evidence.id || decision.tenantId !== evidence.tenantId || decision.deliveryId !== evidence.deliveryId) return false;
    const matches = decisionEvents.filter((event) => meta(event.metadata)?.decisionId === decision.id);
    if (matches.length !== 1) return false;
    const event = matches[0], m = meta(event.metadata);
    if (!common(event) || event.actorId !== decision.actorId || event.action !== `DELIVERY_EVIDENCE_${decision.action}` ||
        m?.correlationId !== decision.correlationId || (m?.reasonCode ?? null) !== decision.reasonCode ||
        event.createdAt.getTime() !== decision.createdAt.getTime()) return false;
  }
  const by = (action: string) => decisions.filter((d) => d.action === action);
  const reviews = by("REVIEWED"), rejected = by("REJECTED"), verified = by("INTEGRITY_VERIFIED"), revoked = by("REFERENCE_REVOKED");
  if (reviews.length > 1 || rejected.length > 1 || verified.length > 1 || revoked.length > 1 || rejected.length + verified.length > 1 ||
      (reviews[0]?.actorId ?? null) !== evidence.reviewedById || Boolean(revoked.length) !== Boolean(evidence.referenceRevokedAt)) return false;
  if (evidence.state === "SUBMITTED") return reviews.length === 0 && rejected.length === 0 && verified.length === 0;
  if (evidence.state === "REVIEWED") return reviews.length === 1 && rejected.length === 0 && verified.length === 0;
  if (evidence.state === "REJECTED") return rejected.length === 1 && verified.length === 0;
  if (evidence.state === "INTEGRITY_VERIFIED") return reviews.length === 1 && verified.length === 1 && rejected.length === 0;
  return false;
}
