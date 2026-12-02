# Procurement review authority and decision workflow

**Status:** Phase 27A implementation in progress; review decision workflow remains a separate acceptance gate.  
**Scope:** Review of a buyer-selected supplier quote before any purchase-order creation or inventory/capacity commitment.  
**Release posture:** Sandbox and synthetic data only. No supplier communication, commercial commitment, purchase order, stock/capacity reservation, payment, dispatch, production migration, or deployment.

## 1. Security boundary

The buyer's `ORDER_SUBMIT` capability is not procurement-review authority. Supplier `OFFER_WRITE` is not procurement-review authority. A selected offer is a buyer preference and a review candidate; it is not an accepted supplier contract, purchase order, inventory reservation, or dispatch instruction.

The review decision must be made by an authenticated internal staff principal. It must fail closed if the staff account is inactive, the server-side session is missing/revoked/expired, MFA is absent or stale, the staff capability is absent, or the review target is outside the authorized procurement scope.

## 2. Proposed dedicated authority

Add a distinct staff capability named `PROCUREMENT_REVIEW` (or an equivalently explicit name selected after inspecting the canonical RBAC allowlist). Do not reuse `PROCUREMENT_DRAFT`, `RECEIPT_REVIEW`, `STOCK_QUALITY`, `FINANCE`, or buyer-facing permissions as a substitute.

The capability is an explicit per-user grant, not an automatic consequence of a role label. The existing role remains a coarse organizational classification. The canonical role-to-capability allowlist must be updated and tested so that:
- `OWNER` can perform the review only under the existing owner policy and MFA/session gates.
- `PROCUREMENT` may receive `PROCUREMENT_REVIEW` only through an explicit owner-authorized grant.
- `OPERATIONS`, `SUPPORT`, `FINANCE`, `SECURITY`, and `AUDITOR` do not gain review authority by implication.
- AI, service bots, suppliers, and buyers cannot receive or exercise this authority.
- No self-service elevation, role mutation, or implicit default grant is introduced.

The Phase 27A implementation uses the existing `StaffUser.commerceCapabilities`, `commerceVersion`, `StaffSession`, `StaffMfaCredential`, `OwnerBootstrapState`, and `AuditEvent` records. The initial owner is identified by the immutable one-time bootstrap record; a role label alone is insufficient. The dedicated capability is owner-granted only to an active, MFA-enforced `PROCUREMENT` staff account. The route and transaction are being validated by CI before any review-decision workflow is added. Never create a second, parallel RBAC implementation.

## 3. Separation of duties

A staff member who prepared or materially changed the procurement draft must not approve that same draft. The service must compare immutable staff principal IDs, not display names or email strings. If the creator identity is absent or cannot be proven, review is blocked.

A reviewer may:
- approve the selected offer for the next controlled procurement step; or
- reject it with a required reason code and concise explanation.

A reviewer may not silently edit the selected offer, change quantities/prices, substitute a supplier, extend validity, or alter buyer requirements. Such changes require a new buyer selection/review candidate and a fresh review.

## 4. Reviewable snapshot and eligibility

The review candidate must be derived server-side from the buyer's persisted selection and its exact submitted offer. Before presenting or deciding it, revalidate:
- tenant, buyer, request, selected offer, and supplier linkage;
- buyer selection is still pending review and has not already been decided;
- the selected offer remains submitted and unexpired;
- supplier remains approved and current food-safety evidence is valid;
- every requested product and quantity is fully covered;
- KES currency and arithmetic reconcile from immutable line snapshots;
- supplier product availability evidence remains within the configured freshness window;
- cold-chain, minimum-order, lead-time, and price-validity constraints remain satisfied;
- the request and offer have not been withdrawn, superseded, or otherwise made ineligible.

If any check cannot be completed, do not approve. Return a non-disclosing conflict or unavailable result and retain the candidate for authorized investigation.

## 5. Decision record and concurrency

Persist an append-only decision record containing:
- unique decision ID and stable decision number;
- buyer selection ID and immutable selected offer/request references;
- decision (`APPROVED` or `REJECTED`);
- reviewer staff-user ID and the staff session/MFA verification timestamp used for authorization;
- decision timestamp, required reason code, and bounded explanation;
- immutable monetary and quantity snapshot references or hashes;
- policy/version identifier and audit correlation ID.

Perform eligibility revalidation, separation-of-duties enforcement, state transition, decision insertion, and audit insertion in one database transaction. Use a row lock or equivalent serializable concurrency control on the review candidate. A repeated identical decision may return the existing result idempotently; a conflicting second decision must return a conflict and must never overwrite the first decision. The audit record must not be mutable through the review API.

## 6. State machine

`PENDING_REVIEW -> APPROVED` or `PENDING_REVIEW -> REJECTED`.

No transition out of a terminal decision is allowed in this milestone. Corrections require a new, linked review candidate with a fresh immutable snapshot and a reason. Do not add a generic status-update endpoint.

Approval means only that the selected offer passed this internal procurement review. It does **not** create or approve a purchase order, accept a supplier contract, reserve supplier capacity or stock, create a customer order, trigger a supplier notification, authorize payment, or authorize dispatch. Those actions require separate, explicit workflows and authority gates.

## 7. API and privacy requirements

The eventual review queue and decision routes must:
- require same-origin/CSRF protection for mutations;
- use server-side staff sessions and fresh capability checks on every request;
- avoid trusting client-supplied reviewer IDs, tenant IDs, prices, totals, supplier status, or eligibility flags;
- return minimal fields and non-disclosing 404/409 responses for cross-scope or stale records;
- apply bounded request bodies and strict input schemas;
- write audit events atomically with decisions;
- never expose internal secrets, session tokens, or unrelated buyer/supplier data.

## 8. Required tests before implementation can be called complete

1. No session, revoked/expired session, inactive staff, stale/missing MFA, and missing capability all fail closed.
2. Role alone does not grant review authority; unauthorized role/capability combinations are denied.
3. Buyer, supplier, driver, and AI/service identities cannot review.
4. Draft creator cannot approve/reject their own candidate.
5. Cross-tenant, cross-buyer, wrong-request, and wrong-offer identifiers do not disclose existence.
6. Expired offer, stale availability, invalid food-safety evidence, incomplete coverage, mismatched totals, currency mismatch, and changed selection are rejected.
7. Concurrent decisions yield exactly one terminal decision.
8. Idempotent retry returns the original decision; opposite decision conflicts.
9. Audit insertion failure rolls back the state transition and decision.
10. Review approval does not create a PO, capacity reservation, stock reservation, supplier message, payment, or dispatch.
11. Migration is validated and exercised only against disposable CI PostgreSQL; no persistent database migration is applied.

## 9. Implementation gate

Before implementing this workflow, inspect and reuse the repository's canonical:
- staff permission allowlist and capability evaluator;
- staff session/MFA resolver;
- owner-only capability grant path;
- buyer quote-selection service and transaction/locking conventions;
- audit-event schema and helper;
- test database fixtures and CI workflow.

If any canonical component cannot be located or its guarantees cannot be demonstrated, stop and report the exact blocker rather than introducing a parallel security boundary.

## 10. Explicitly out of scope

Purchase-order creation or approval, supplier contract acceptance, supplier notifications, capacity or stock reservation, inventory ownership changes, customer order conversion, payments/refunds/payouts, delivery booking, production migrations, provider activation, and production deployment.
