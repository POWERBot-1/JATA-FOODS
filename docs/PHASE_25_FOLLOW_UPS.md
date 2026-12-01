# Scoped follow-up work after Phase 25

These are engineering work items, not completed features or GitHub issues. Status is NOT TESTED unless otherwise stated. Never execute live actions without the separate owner approvals and release gates.

## Delivery: complete Issue #31 (critical)

- Reproduce and explain the two historic failing CI test runs using the original logs; failing tests must be corrected and rerun. GitHub log access is currently blocked.
- Exercise service, route and PostgreSQL concurrency for acceptance versus expiry/cancellation, competing offers, partner changes, stale leases and injected audit/tracking failures. Verify all terminal/reassignment cases and transactional rollback.
- Independently review the default-off mock-only offer/response routes and implement a production delivery channel without leaking bearer tokens or contacting real drivers before approval. `DELIVERY_COMMUNICATIONS_DESIGN.md` is a proposed design, not an operational messaging feature. `DELIVERY_PROOF_ARCHITECTURE.md` describes the separate sandbox-only evidence implementation and remaining trust boundaries; build real evidence handling only behind approved tenant/auth/storage/audit foundations. Staff-attested availability and failure/return transitions are not direct driver verification, verified proof, inventory receipt or customer-service resolution.
- Independently review the new scoped legacy-delivery service controls, tenant/driver/partner grant provisioning and revocation, all routes not yet scoped, and the test-only audit trigger design, tenant identity and row-level enforcement, database role separation, external immutable checkpoints, audit retention and controlled staff deletion. Driver review cannot approve from submitted document references; implement an authorized independent verifier before re-enabling approval. Evidence decision/audit comparison detects selected one-sided changes only; coordinated privileged rewriting can evade it. The CI fixture is not a deployed migration, does not protect decision rows and is not protection against database owners.
- Implement independently reviewed evidence storage, tenant provisioning and cross-service isolation, durable retention/legal hold, safe reference reissuance and orphan reconciliation. Expiry or reference revocation does not delete underlying objects; the test adapter has no operational cleanup worker.
- Design and test scheduler, monitoring, alerts, retries and safe operational controls for the disabled expiry worker. Review database constraints for active assignments and every write path; reconcile inconsistent legacy rows before enforcing constraints.
- Obtain independent security review and resolve findings; demonstrate exact-head CI and update Issue #31 only when permissions allow. Do not close it prematurely.

## Supplier and procurement (critical)

- Finish verified onboarding, offer history, requisition/RFQ comparison, approvals, purchase orders, receipt/inspection and settlement record flows with role and concurrency tests. Discovery or recommendations must not authorize purchases. Reconcile owner-only approval/referral documentation with implementation.

## Marketplace and commerce (critical)

- Build connected vendor onboarding, basket and split-order checkout, order history/cancellation, disputes and promotion controls. Retain server-authoritative prices and consent. Verify each state transition and prevent a browser redirect from proving payment.

## Inventory and warehouses (critical)

- Implement and test transactional reservations, releases, stock movements, FEFO and expiry/quarantine/cold-chain checks, including concurrent checkout and reconciliation. Existing models are not evidence of these guarantees.

## Data, providers and release (critical)

- Follow `PRODUCTION_DATABASE_MIGRATION_AND_RECOVERY_PLAN.md`: inspect only an authorized target, review versioned migrations, rehearse in staging and test restores. CI schema push is disposable-only.
- Independently verify official WhatsApp and Paystack sandbox configuration and workflows when authorized. No live messaging, charge, payout or deployment follows from this document.
- Complete marketing/visual studio, secure management and end-to-end acceptance with mobile and desktop visual review before any release authorization.

- Complete reviewed buyer tenant and delegator bootstrap/revocation, independent review of evidence submit/review grants with expiry, production inventory/reconciliation and secure recovery after driver grant revocation. No existing users receive blanket grants. The initial staff/driver/partner provisioner cannot bootstrap itself.
