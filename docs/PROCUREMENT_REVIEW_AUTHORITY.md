# Procurement review authority and decision workflow

**Status:** Corrected source revision `5e068ad` passed exact-head CI run #1217 (tests, Prisma validation/generation, disposable PostgreSQL schema push, typecheck, lint, production build, and marketplace smoke test). Later commits `7f69a0a` and `2ce38b4` are documentation-only. PR #51 remains OPEN / DRAFT / NOT MERGED and is stacked on `phase-26/buyer-selection-status`; dependency PRs #34–#50 remain open. Independent security review has been requested but no independent review submission/findings have been received. The decision record is unique and append-only through the implemented application workflow; **database-level UPDATE/DELETE immutability is not enforced by a trigger or privilege boundary in this phase** and must not be described as cryptographically or database immutable.  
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

The Phase 27A implementation uses the existing `StaffUser.commerceCapabilities`, `commerceVersion`, `StaffSession`, `StaffMfaCredential`, `OwnerBootstrapState`, and `AuditEvent` records. The initial owner is identified by the immutable one-time bootstrap record; a role label alone is insufficient. The dedicated capability is owner-granted only to an active, MFA-enforced `PROCUREMENT` staff account. Phase 27B uses the same canonical `lockStaffAuthorization` transaction gate and does not introduce a parallel RBAC implementation.

## 3. Separation of duties

A staff member who prepared or materially changed the procurement draft must not approve that same draft. The current review candidate is `BuyerQuoteOfferSelection`, created from a buyer `CommercePrincipal`; it is not a staff-authored procurement draft and the schema has no internal staff creator field. Buyer identity is not staff review authority. Therefore there is no internal draft creator to compare for this current candidate type. Any future staff-authored or staff-materially-edited draft MUST persist immutable creator staff-user identity and enforce reviewer != creator before it can enter this workflow. Do not infer creator identity from display names, email, or buyer principal IDs.

A reviewer may:
- approve the selected offer for the next controlled procurement step; or
- reject it with a required reason code and concise explanation.

A reviewer may not silently edit the selected offer, change quantities/prices, substitute a supplier, extend validity, or alter buyer requirements. Such changes require a new buyer selection/review candidate and a fresh review.

## 4. Reviewable snapshot and eligibility

The review candidate must be derived server-side from the buyer's persisted selection and its exact linked offer. Before approval, revalidate:
- tenant, buyer, request, selected offer, and supplier linkage;
- buyer selection is still pending review and has not already been decided;
- the selected offer remains submitted and unexpired;
- supplier remains `APPROVED`, food-safety verification is true, evidence reference exists, and verification validity bounds include the database decision time;
- every requested product and quantity is fully covered;
- KES currency and arithmetic reconcile from immutable line snapshots;
- live supplier-product availability is true, current available quantity covers the requested quantity, and the last availability confirmation is no older than 24 hours (and is not future-dated);
- product remains active, supplier product currency is KES, line snapshot product identity and arithmetic reconcile, minimum order is met, cold-chain capability is present when required, and supplier-product price validity has not expired;
- the request and offer have not been withdrawn, superseded, or otherwise made ineligible.

If any approval check cannot be completed, do not approve. A rejection is a negative control decision and must remain available for expired, non-compliant, incomplete, or otherwise ineligible offers, provided the pending selection and its request/offer linkage are intact. Record the current linked snapshot and the reviewer's reason. Return a non-disclosing conflict or unavailable result when the selection/linkage itself cannot be verified.

## 5. Decision record and concurrency

Persist an append-only decision record containing:
- unique decision ID and stable decision number;
- buyer selection ID and immutable selected offer/request references;
- decision (`APPROVED` or `REJECTED`);
- reviewer staff-user ID and the staff session/MFA verification timestamp used for authorization;
- decision timestamp, required reason code, and bounded explanation;
- immutable monetary and quantity snapshot references or hashes;
- policy/version identifier and audit correlation ID.

Perform eligibility revalidation, separation-of-duties enforcement, state transition, decision insertion, and audit insertion in one database transaction. Use a row lock or equivalent serializable concurrency control on the review candidate. A repeated identical decision may return the existing result idempotently; a conflicting second decision must return a conflict and must never overwrite the first decision. The audit record must not be mutable through the review API. This implementation has no decision-update/delete route; database-level immutability remains a separate hardening item and is not guaranteed by this phase.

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

## 10. Implemented Phase 27B guardrails

- `BuyerQuoteOfferSelectionStatus` supports terminal `APPROVED` and `REJECTED` states.
- `ProcurementReviewDecision` stores a unique decision per selection, reviewer/session/MFA metadata, reason, explanation, policy version, decision time, and SHA-256 snapshot hash.
- Queue and decision API use the verified staff cookie, trusted-origin checks, strict request fields, bounded body size, and canonical `PROCUREMENT_REVIEW` authorization.
- Decision transaction locks the selection and writes the state transition, decision, and audit event atomically.
- Approval revalidates supplier and offer eligibility, selection/request tenant/buyer/principal/membership linkage, linked membership and cart identity, supplier-product ownership and product identity, product/quantity coverage, arithmetic, current availability, price validity, and cold-chain requirements.
- Rejection does not require positive eligibility; it remains possible for an expired or non-compliant offer so a reviewer can record a negative decision.
- The current buyer-created selection has no staff creator identity; any future staff-authored draft is blocked from this workflow until immutable creator identity and reviewer separation checks are implemented.
- The SQL migrations remain source-only; no persistent database was migrated.

## 11. Explicitly out of scope

Purchase-order creation or approval, supplier contract acceptance, supplier notifications, capacity or stock reservation, inventory ownership changes, customer order conversion, payments/refunds/payouts, delivery booking, production migrations, provider activation, and production deployment.


- Duplicate product IDs in buyer request lines fail closed during approval. The upstream buyer-cart model already enforces `@@unique([cartId, productId])`, and quote-request creation snapshots those unique cart lines; the approval guard remains defense-in-depth. A database uniqueness constraint on request lines is deferred until historical rows have been audited and a reviewed cleanup/rollout plan exists; no persistent data has been inspected or modified by this PR.


## 12. Exact-head verification and remaining gates

- CI run #1217 completed successfully: dependency audit gate, Prisma schema validation and client generation, disposable PostgreSQL schema push, typecheck, lint, full tests, production build, and marketplace smoke test all PASS.
- The disposable schema push is not a persistent migration. No production or staging database migration was applied.
- Independent adversarial review remains NOT RECEIVED. Internal source inspection is not a substitute for an independent reviewer.
- Database-level decision-record immutability (UPDATE/DELETE prevention), operational queue usability, and a separate purchase-order lifecycle remain future work. No PO, reservation, supplier communication, payment, dispatch, or deployment is authorized by this phase.
