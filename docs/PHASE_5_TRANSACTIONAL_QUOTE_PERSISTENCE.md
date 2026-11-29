# Phase 5 — transactional buyer quote persistence

## Scope

This phase adds a server-side service that reads buyer and price records from PostgreSQL and persists a quote, its lines, an audit event and its idempotency response in one Prisma interactive transaction.

## Implemented

- Buyer must exist and have ACTIVE status (enforced again by the pure quote domain service).
- Product must be ACTIVE and have an eligible KES price valid at the quote timestamp.
- Buyer-specific price rows take precedence over standard catalogue prices.
- Minimum quantities and price validity are evaluated by the shared quote domain service.
- Decimal database values are converted to integer minor units / thousandths before calculation; totals are written back as fixed-scale Prisma Decimal values.
- Quote, quote lines, audit event and idempotency response are committed atomically at Serializable isolation.
- SHA-256 request fingerprint prevents reuse of the same idempotency key for a different request.
- A matching completed retry returns the original quote result; a conflicting key is rejected.
- Quote schema now stores discountTotal so the persisted financial breakdown reconciles to total.

## Boundaries and remaining gates

- No API route calls this service yet. Authentication, staff/buyer authorization, input schema validation, rate limits and request-size limits must be implemented before exposure.
- This service does not reserve stock, create an order, contact a supplier, send WhatsApp messages, charge a customer or initiate payouts.
- Quote number generation is supplied by the caller; it must be collision-resistant and generated server-side at the future API boundary.
- The Prisma transaction path has CI type/schema checks but has not yet been exercised against a disposable PostgreSQL integration database.
- No migration has been applied to any database. Migration generation/review and disposable DB integration tests remain required.
- An actorId, when supplied, must refer to an existing StaffUser; production routes must derive it from an authenticated session, never request input.
- Serializable transaction retry/backoff for database serialization conflicts is not yet implemented; callers should surface transient failures safely and retry with the same idempotency key.

## Acceptance

- [ ] Prisma schema validation
- [ ] TypeScript typecheck
- [ ] Lint
- [ ] Existing unit tests
- [ ] Production build
- [ ] Disposable PostgreSQL integration test of commit/rollback/idempotency
- [ ] Reviewed migration
- [ ] Authenticated API integration and authorization tests

A green CI run on this branch will prove build-time compatibility, not database runtime behavior.
