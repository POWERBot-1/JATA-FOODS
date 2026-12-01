# Phase 16 — buyer quote acceptance and order conversion

## Implemented service
`convertAcceptedQuoteToOrder` turns an explicitly accepted buyer quote into a JATA FOODS customer order.

- Buyer account must be ACTIVE.
- Quote must belong to that buyer, be SENT, be unexpired and contain lines.
- Delivery site must be active and owned by the same buyer.
- Product status and eligible fulfilment source are rechecked at conversion.
- JATA stock classification requires enough unexpired AVAILABLE stock in an active inventory location.
- If stock is insufficient, an available offer from an APPROVED supplier can route the line to SUPPLIER_DIRECT for procurement review. Current supplier schema has no available-quantity field, so this is a sourcing lead, not a capacity or delivery promise.
- Order status is PENDING_APPROVAL. Quote price, quantities and totals are copied as transaction snapshots.
- Quote conversion, order, lines, audit event and idempotency response commit in one Serializable transaction.
- A repeated request with the same key and payload returns the original order. Reuse with changed input is rejected.

## Deliberate boundaries
- This service is not exposed through an HTTP route yet. The route must derive buyer identity from authenticated buyer credentials and must never trust a buyerId supplied in an untrusted request body.
- No stock reservation or movement is created. A later approved operations step must reserve stock atomically.
- No supplier PO is created or sent. Procurement must separately review supplier capacity, landed cost, delivery terms and approval authority.
- No payment intent, payment verification, WhatsApp message, driver dispatch or payout is created.
- No production database migration, deployment or provider activation is part of this phase.
- The caller must generate a collision-resistant order number server-side and supply a stable idempotency key.

## Acceptance
- [ ] CI: Prisma schema/generation, TypeScript, lint, unit tests and production build
- [ ] Disposable PostgreSQL integration: conversion and idempotent replay
- [ ] Additional tests: wrong buyer, inactive delivery site, expired/converted quote, no fulfilment source, concurrent acceptance
- [ ] Authenticated buyer route and tenant-isolation tests
