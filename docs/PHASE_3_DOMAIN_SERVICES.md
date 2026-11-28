# Phase 3 — order and supply domain services

## Implemented pure domain services
- Order state-transition allowlist with explicit rejection of invalid transitions.
- Payment verification guard before an order may be marked PAID.
- Integer minor-unit money calculations with safe-integer validation, discount bounds and quantity rounding.
- Deterministic supplier offer ranking using approved status, food-safety verification, cold-chain capability, requested quantity, price, lead time, quality and on-time reliability.

## Tests
Vitest unit tests cover valid/invalid order transitions, unverified payment rejection, money rounding and bounds, supplier approval/food-safety eligibility, quantity capacity and cold-chain requirements.

## Boundaries
These are pure domain functions only. They are not yet wired to database transactions, authenticated HTTP endpoints, WhatsApp, Paystack, live suppliers, inventory reservations or dispatch. Supplier ranking is advisory and does not approve suppliers or create purchase commitments. Production state transitions must be enforced in transactional application services and audited.

## Known follow-up requirements
- Ensure transition graph is reconciled with cancellation/refund policy and partial fulfilment.
- Use Decimal database arithmetic for persisted totals; integer minor units are the API/domain representation.
- Add property-based and concurrency tests for stock reservation and idempotent payment webhooks.
- Add role/tenant authorization at every service boundary before routes are exposed.
