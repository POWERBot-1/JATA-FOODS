# JATA FOODS build tracker

Standalone repository: `POWERBot-1/JATA-FOODS`  
Working branch: `build/phase-0-foundation`

## Phase 0 — standalone repo audit (NEXT)
- [ ] Establish application stack, framework, build/test commands and deployment strategy for this repository.
- [ ] Inspect repository contents, branch protections, CI and secret/configuration boundaries.
- [ ] Define standalone data model, database, auth, audit and event/outbox architecture.
- [ ] Design official Meta WhatsApp Cloud API integration for 0724317010; verify ownership and Meta registration before production.
- [ ] Define Paystack integration using the intended JATA AFTERCALL merchant arrangement only after account/Till mapping is verified; no source dependency on JATA AFTERCALL.
- [ ] Establish mock WhatsApp, supplier, inventory, driver and payment adapters.
- [ ] All feature flags OFF; no production credentials or live calls.

## Build order
- [ ] 0. Standalone audit + sandbox harness
- [ ] 1. Catalog + customer + consent + basket + order domain
- [ ] 2. WhatsApp menu, order parsing, basket confirmation, quote and order status
- [ ] 3. Supplier lead acquisition + onboarding + verification + RFQ
- [ ] 4. Supply-link sourcing + procurement + inventory/warehouse + batch/expiry
- [ ] 5. Driver onboarding + delivery marketplace + dispatch + POD
- [ ] 6. Paystack sandbox lifecycle, webhook, idempotency and reconciliation
- [ ] 7. Follow-ups, reorder, feedback, referrals, opt-out, templates and caps
- [ ] 8. Analytics, demand forecast, market/supplier trend, margin and delivery density
- [ ] 9. Pilot-readiness security/compliance/operations review

## Gates
- [ ] Standalone GitHub repository; no PRs or implementation branches in JATA AFTERCALL.
- [ ] All feature flags default OFF.
- [ ] No production secrets or live WhatsApp traffic.
- [ ] No live payment, payout, supplier commitment or deployment.
- [ ] Tests and evidence attached to each PR.
- [ ] Explicit PASS/FAIL/BLOCKED/NOT TESTED status.
- [ ] Human approval for supplier/driver activation, safety exceptions, refunds, payouts, contracts and production enablement.

A documentation commit is not implementation. Do not mark work complete without code, test output or verifiable provider evidence.
