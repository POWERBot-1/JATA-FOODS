# JATA FOODS build tracker

Standalone repository: `POWERBot-1/JATA-FOODS`

## Current engineering branches
- Phase 1: `build/phase-1-twiga-distribution-foundation`
- Phase 2: `build/phase-2-commerce-data-foundation`
- Phase 3: `build/phase-3-order-supply-domain-services`
- Phase 4: `build/phase-4-catalogue-buyer-quotes`
- Phase 5: `build/phase-5-transactional-quote-persistence`

## Phase 0 — standalone repository
- [x] Independent repository and branch established.
- [x] Product boundary and sandbox-first governance documented.
- [x] Phase 1 CI quality workflow passes on commit `ab5564400e6d5408eb76c98f0ce926a6141c464d`.
- [ ] Database/auth/audit/outbox runtime implementation.
- [ ] Meta WABA/phone ownership and Cloud API credentials verified.
- [ ] Paystack merchant/Till mapping and supported checkout method verified.

## Phase 1 — distribution foundation
- [x] Next.js App Router, React and TypeScript application skeleton.
- [x] Original responsive JATA FOODS landing-page foundation.
- [x] CI checks for install, typecheck, lint and build.
- [x] Twiga-style distribution operating model: demand aggregation, supplier acquisition, procurement/RFQs, hybrid fulfilment, cross-dock, traceability and route economics.
- [x] Architecture decisions and integration safety boundaries documented.
- [x] CI PASS: install, typecheck, lint and production build.
- [ ] PR review/merge; do not merge until the stacked base is reviewed.
- [x] Phase 4 catalogue and buyer quote drafting CI PASS (run 46151529523).

## Phase 2 — commerce data foundation
- [x] Initial Prisma/PostgreSQL domain schema drafted for staff, buyers, suppliers, catalogue, quotes, orders, procurement, stock lots/movements, deliveries, payments, consent, audit, idempotency and outbox.
- [x] Example environment file contains placeholders only.
- [x] Prisma CLI/client pinned in package manifest.
- [x] CI includes Prisma schema validation with a disposable dummy DATABASE_URL.
- [x] Prisma enum formatting corrected after first CI failure; corrected schema validation CI PASS (run 46151213182).
- [ ] Generate and review first migration against an isolated disposable database.
- [x] Add pure order state-transition, integer minor-unit money and supplier-ranking domain services with unit tests.\n- [ ] Wire domain services to authenticated API routes and enforce staff/buyer authorization.
- [x] Add transactional buyer quote persistence with audit and idempotency records (database integration testing pending).
- [ ] Implement authentication, MFA and authorization before exposing internal operations.

## Product build sequence
- [x] Pure quote drafting with buyer-specific pricing, minimum quantities, price validity, KES totals and quote expiry.
- [x] Add Prisma transaction service to persist buyer quotes, lines, audit events and idempotency responses (CI pending; PostgreSQL runtime not tested).\n- [ ] Authenticated persisted catalogue, buyer profiles, consent, basket and order workflows.
- [ ] 4. WhatsApp menu, order parsing, confirmation and status (mock transport).
- [ ] 5. Supplier acquisition, verification, catalogue/stock updates and RFQ.
- [ ] 6. Supply-link matching, procurement drafts, inventory, hubs and batch/expiry.
- [ ] 7. Driver onboarding, carrier eligibility, dispatch and proof of delivery (mock).
- [ ] 8. Paystack sandbox lifecycle, webhook verification and reconciliation.
- [ ] 9. Follow-ups, reorders, feedback, referrals, opt-out and template controls.
- [ ] 10. Analytics, forecasting, supplier performance, route density and contribution margin.
- [ ] 11. Regional pilot-readiness security, food-safety, compliance and operations review.

## Twiga-style distribution principles
- Demand-led procurement and pooled buying.
- Multi-source supplier acquisition and human-verified onboarding.
- Transparent RFQs, landed-cost calculation and supplier scorecards.
- Hybrid fulfilment: JATA-held stock, supplier-direct and cross-dock/partner hubs.
- Lot/batch traceability, receiving checks, FEFO/FIFO, quarantine and recall controls.
- Route-aware delivery, cold-chain eligibility and on-time/in-full measurement.
- Contribution margin per delivered order; not GMV-only growth.
- Start in one verified service zone; no premature nationwide warehouse/fleet build.

## Release and authority gates
- All feature flags default OFF.
- No production secrets or real customer data in code or CI.
- No live WhatsApp sends, live charges, payouts, supplier commitments, production migrations or deployment.
- Human approval for supplier/driver activation, contracts, credit, refunds, payouts, safety exceptions and production enablement.
- No JATA AFTERCALL source-code dependency; any integration requires a reviewed external API contract and owner authorization.
- Tests and evidence attached to each PR; report PASS/FAIL/BLOCKED/NOT TESTED honestly.

A documentation or UI scaffold commit is not a functioning commerce system. Do not mark a domain complete without implementation and test evidence.
