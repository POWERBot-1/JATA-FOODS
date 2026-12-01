# JATA FOODS build tracker

Standalone repository: `POWERBot-1/JATA-FOODS`

## Current engineering branch
`build/phase-1-twiga-distribution-foundation`

## Phase 0 — standalone repository
- [x] Independent repository and branch established.
- [x] Product boundary and sandbox-first governance documented.
- [ ] Runtime install, lint, typecheck and production build verified in CI.
- [ ] Database, auth, audit and outbox implementation.
- [ ] Meta WABA/phone ownership and Cloud API credentials verified.
- [ ] Paystack merchant/Till mapping and supported checkout method verified.

## Phase 1 — distribution foundation
- [x] Select initial application stack: Next.js App Router, React, TypeScript, GitHub Actions.
- [x] Add mobile-responsive JATA FOODS landing-page foundation with graphite/lime identity.
- [x] Document Twiga-style B2B distribution patterns: demand aggregation, supplier network, procurement/RFQs, hybrid fulfilment, cross-dock, quality traceability and route economics.
- [x] Record architecture decisions and integration safety boundaries.
- [x] Add CI workflow for install, typecheck, lint and build.
- [ ] CI results verified; fix any failures before advancing.
- [ ] Add database schema and migration strategy after CI baseline.
- [ ] Add role-based internal operations authentication and audit events.
- [ ] Add mock adapters and domain-level tests.

## Product build sequence
- [ ] 2. Catalogue, buyer profiles, consent, basket, quotes and order state machine.
- [ ] 3. WhatsApp menu, order parsing, confirmation and status (mock transport).
- [ ] 4. Supplier acquisition, verification, catalogue/stock updates and RFQ.
- [ ] 5. Supply-link matching, procurement drafts, inventory, hubs and batch/expiry.
- [ ] 6. Driver onboarding, carrier eligibility, dispatch and proof of delivery (mock).
- [ ] 7. Paystack sandbox lifecycle, webhook verification and reconciliation.
- [ ] 8. Follow-ups, reorders, feedback, referrals, opt-out and template controls.
- [ ] 9. Analytics, forecasting, supplier performance, route density and contribution margin.
- [ ] 10. Regional pilot-readiness security, food-safety, compliance and operations review.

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
