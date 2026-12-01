# Phase 24 — Delivery partner network and fulfilment

**Phase 25 restriction:** Driver approval now fails closed pending independent document verification. The legacy `VERIFY_DOCUMENTS` action records staff attestation of references, not verification. Existing approved records are not evidence of independent checks. Selected delivery APIs also require explicit buyer, staff, driver and partner grants; see `PHASE_25_DELIVERY_HARDENING.md`.

## Boundaries
- This phase stays in `POWERBot-1/JATA-FOODS`; no JATA AFTERCALL changes.
- Driver/partner applications remain APPLIED until OWNER/OPERATIONS verification and approval.
- Assignment is allowed only when the customer order is `READY_FOR_DISPATCH`.
- A delivery can have only one active accepted assignment; concurrent acceptance must fail closed.
- Partner service areas, vehicle capacity, cold-chain capability, availability and document expiry are hard eligibility gates.
- Tracking is event-based. No continuous GPS history or raw identity documents are stored in the application database.
- No automatic third-party dispatch, driver payouts, buyer charges, live messages or provider integrations.

## Phase 24A — partner and driver onboarding
1. Partner and driver intake with county/locality, vehicle type, capacity and evidence references.
2. Manual identity, licence, insurance and food-handling verification with expiry.
3. OWNER/OPERATIONS review and MFA-gated approval/rejection/suspension.
4. Driver availability and service-area records.

## Phase 24B — delivery jobs and matching
1. Create a delivery job only from an order in `READY_FOR_DISPATCH`.
2. Match approved drivers by service area, capacity, vehicle, cold-chain capability, availability and current evidence.
3. Create bounded assignment offers with expiry; enforce one active assignment per delivery and no conflicting driver assignments.
4. Record accepted/declined/expired offers and all transitions in an audit trail.

## Phase 24C — tracking and proof of delivery
1. Record pickup, in-transit, delivered, failed and returned events with actor and timestamp.
2. Capture proof-of-delivery reference and recipient acknowledgement metadata.
3. Keep GPS ingestion out of scope until a separate privacy/security review.

## Release gates
- Exact-head CI: npm audit, Prisma validation/generation, PostgreSQL schema push, TypeScript, ESLint, full unit/integration tests and production build.
- No external courier integration, customer payment, driver payout, production migration or deployment without explicit owner approval.
