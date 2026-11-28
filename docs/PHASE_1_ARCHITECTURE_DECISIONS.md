# JATA FOODS — Phase 1 Architecture Decisions

**Status:** Proposed foundation; implementation begins in this branch.  
**Repository:** POWERBot-1/JATA-FOODS  
**Boundary:** Standalone source, data, secrets, deployment and release lifecycle.

## Decision 1 — Application stack

- Next.js App Router + React + TypeScript for internal operations UI and server endpoints.
- PostgreSQL as the system of record; Prisma ORM/migrations once database provisioning is approved.
- Zod for runtime validation at trust boundaries.
- Vitest for unit/domain tests; Playwright later for browser workflows.
- GitHub Actions for CI.
- Provider adapters behind interfaces; mock implementations are the default.
- No external provider is activated by this foundation.

This is a starting decision, not evidence that a database, hosting account or provider is connected. Dependencies and framework versions must be pinned and verified by CI before application features are considered ready.

## Decision 2 — Domain boundaries

Initial bounded contexts:
- Identity & access: staff roles, MFA policy, sessions, audit.
- Buyer & consent: business profiles, contacts, delivery sites, messaging preferences.
- Catalogue & pricing: SKU, units, pack sizes, price lists, price validity.
- Orders & quotes: basket, quote, approval, order state machine.
- Supply & procurement: supplier applications, verification, RFQs, quote comparison, PO drafts.
- Inventory & quality: locations, stock ledger, reservations, lots, expiry, quarantine, recalls.
- Fulfilment & delivery: fulfilment plans, dispatch, carrier eligibility, proof of delivery.
- Payments & finance: payment intent, verified events, ledger and reconciliation.
- Messaging: inbound events, outbox, templates, opt-out and delivery receipts.
- Analytics: operational metrics with lineage.

## Decision 3 — Twiga-style operating pattern

Adopt demand aggregation, multi-supplier sourcing, supplier scorecards, buyer procurement lists, RFQ/PO workflows, cross-dock/partner hubs, traceability and route-density economics. JATA FOODS remains the independent operator and brand. Start with a regional pilot, not nationwide physical infrastructure.

## Decision 4 — Integration safety

- WhatsApp: official Meta Cloud API only; mock adapter until WABA/number ownership and credentials are verified.
- Payments: mock provider first; Paystack sandbox only after merchant/Till mapping and API capability are verified. No JATA AFTERCALL source-code imports.
- Suppliers, stock, drivers and delivery: synthetic/mock fixtures only in development.
- All feature flags default OFF.
- No production database, real customer data, live messages, charges, payouts, supplier commitments or deployment from this branch.

## Decision 5 — Transactional integrity

Use database transactions for order confirmation, stock reservation, purchase-order approval and payment state transitions. Add an outbox for reliable event publication, idempotency keys for inbound provider events and commands, immutable audit events, explicit state machines and concurrency tests.

## Decision 6 — Authority model

Owner authority is separate from AI and staff permissions. Staff roles are least-privilege. MFA is required for privileged roles. AI can recommend and draft but cannot grant roles, activate providers, commit unapproved purchases, issue refunds, move money, override food safety or enable production.

## Open decisions / blocked evidence

- Exact pilot county/service zone and operating hours.
- Legal entity, tax treatment and invoicing requirements for JATA FOODS.
- Meta WABA ownership and phone-number registration for 0724317010.
- Paystack merchant/Till mapping and supported API checkout method.
- Approved suppliers, food categories/specifications, facilities and cold-chain partners.
- Delivery fleet/carrier contracts and service-level agreements.
- Hosting and database account selection.
- Food handling, veterinary, county and other applicable regulatory requirements.

These remain explicit blockers; do not invent values or mark them complete.
