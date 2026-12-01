# Phase 23 — Supplier acquisition, qualification and sourcing

## Boundaries
- This work stays in `POWERBot-1/JATA-FOODS`; JATA AFTERCALL is not modified.
- Supplier applications create `APPLIED` records only. No public submission can approve a supplier.
- Supplier approval requires an active OWNER/PROCUREMENT staff session, enabled and verified MFA, recent MFA verification, and current food-safety evidence.
- Supplier offer availability and prices are time-bounded. Unapproved, suspended, rejected, unavailable, expired or food-safety-expired suppliers must not be eligible for sourcing.
- Supplier acquisition source attribution is metadata only; no email, WhatsApp, SMS or external outreach is sent.
- No supplier PO is transmitted, no stock is reserved, no buyer payment is charged, and no courier is dispatched.

## Phase 23A — acquisition and qualification
1. Public supplier application page and API collecting business identity, contact, county/locality, supplier type and product categories, with body limits, same-origin checks, signed-proxy IP rate limiting, idempotency, and source/referral attribution.
2. OWNER/PROCUREMENT staff can create expiring, usage-limited referral links; only token hashes are stored and successful applications consume referral use atomically.
3. Supplier lifecycle: LEAD → APPLIED → UNDER_REVIEW → APPROVED / REJECTED / SUSPENDED.
4. OWNER/PROCUREMENT review actions with recent MFA and active session revalidation.
5. Food-safety evidence reference and expiry are required before approval; in this phase the reference is staff-entered and manually attested, with document upload/external regulatory verification not yet integrated.
6. Every state change writes an audit event in the same transaction.
7. PostgreSQL tests cover idempotent applications, duplicate contact, evidence gating, concurrent approval, suspension and invalid transitions.

## Phase 23B — offer catalogue and sourcing
1. Procurement-managed supplier offers with supplier SKU, unit cost, MOQ, available quantity, capacity, lead time, cold-chain capability and price expiry.
2. Eligibility excludes stale prices, stale food-safety evidence, unavailable offers and insufficient quantity.
3. Deterministic ranking includes price, lead time, quality/reliability and county/locality fit.
4. Buyer quote sourcing creates a recommendation/draft only; no purchase order is approved or transmitted.

## Release gates
- Exact-head CI: npm audit, Prisma validation/generation, PostgreSQL schema push, TypeScript, ESLint, full unit/integration tests and production build.
- Commit an npm lockfile before release.
- Independent security review and owner approval before any production migration, provider activation, merge or deployment.


## Validation snapshot
- CI run #590 passed on exact branch head `23a4ec199b7f367f35a1804ca88793c642907631`: npm audit gate, Prisma validation/generation, PostgreSQL schema push, TypeScript, ESLint, full tests and production build.
- PostgreSQL coverage includes supplier application idempotency and duplicate contact, public intake rate-limit reset, food-safety approval gates, concurrent approval, supplier offer eligibility and stale availability filtering.


## Latest validation
- CI run #614 passed on exact tested code head `824ff3470a51356025306658c786fbd1f945932f`: dependency audit, Prisma validation/generation, PostgreSQL schema push, TypeScript, ESLint, full tests and production build.
- Referral integration tests verify hashed token storage, bounded use count, attribution persistence and idempotent replay without consuming another use.
