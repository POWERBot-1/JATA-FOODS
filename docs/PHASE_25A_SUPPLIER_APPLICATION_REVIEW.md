# Phase 25A — supplier application intake and review workspace

Status: **implementation slice committed on a dedicated branch; full Phase 25 remains incomplete and unaccepted.**

## Repository baseline
- Base: `main` at `9fd75c959ab75df99c1f89b0fac420fc18d1bf8e`.
- PR #30 and PR #32 are already merged; there were no open pull requests at Phase 25 start.
- Existing catalogue read model, supplier application service, staff review service, supplier-offer domain services, supplier memberships, audit events and security gates were reused.

## Implemented in this slice
1. Supplier applications now accept an applicant contact name and optional business description.
2. The fields are validated and persisted on the existing Supplier record; old service callers remain compatible.
3. The public application form collects the new information.
4. Added a staff-only supplier application queue API. It requires an authenticated staff session and the existing `supplier:read` permission, returns at most 100 records, and uses no-store responses.
5. Added a staff supplier review page using the existing review API. It supports starting review, recording a food-safety evidence reference and expiry, approving after verification, and rejecting. Existing backend authorization remains authoritative.
6. Added integration assertions for persistence of the new application fields.

## Existing functionality reused
- Public catalogue query already returns only ACTIVE products with a current published standard price and an eligible JATA stock lot or approved supplier offer.
- Search, category filtering, pagination and product detail pages already exist.
- Supplier intake already has server-side validation, E.164 phone validation, same-origin checks, signed-proxy IP rate limiting, idempotency, duplicate-phone protection and an audit event.
- Supplier approval already requires an OWNER/PROCUREMENT staff session, recent MFA, and current food-safety evidence; final approval is OWNER-only.
- Supplier offer and supplier membership domain services already enforce capabilities and supplier scoping.

## Explicit blockers / not implemented in this slice
- **Supplier self-service authentication/workspace:** no verified supplier identity provider callback or supplier session issuance route exists. Existing commerce session issuance and resolution intentionally accept CUSTOMER principals only. Do not bypass this boundary or trust a supplier ID supplied by the browser.
- **Supplier product creation:** the current catalogue has centrally managed Product records; SupplierProduct represents a supplier offer against an existing active Product. This slice does not let suppliers create new global Product records. A separate product-proposal and staff publication workflow is required.
- **Document upload:** no approved private document-storage integration is configured. The staff food-safety evidence reference is a manually attested reference, not an uploaded or independently verified regulatory document.
- **Supplier membership provisioning:** existing membership grants require an active supplier principal and OWNER authorization, but no supplier identity proofing/onboarding mechanism is exposed.
- **Production database migration, provider activation, checkout, payment, dispatch and deployment:** not performed and remain outside scope.

## Validation
- Source-level review performed through GitHub.
- No local build, typecheck, lint, or test command has been executed by this agent.
- GitHub Actions for this exact PR head must complete before this slice can be considered CI-verified.
- Production schema compatibility and migration readiness are NOT TESTED. No production database changes have been made.

## Acceptance state
This is **Phase 25A**, not full Phase 25. The end-to-end definition of done (supplier self-service login, product submission/proposal, authorized publication, and customer discovery of genuine published products) remains BLOCKED by the supplier identity boundary and missing product-proposal workflow.
