# Phase 14 — combined Twiga-style supply network and Jumia-style marketplace

## Decision
JATA FOODS is one integrated food-commerce and distribution platform. The customer-facing marketplace and the supply/procurement network are two coordinated sides of the same order lifecycle, not separate products.

- **Marketplace experience (broad Jumia-style conventions):** discover products, browse categories, compare approved offers, view seller/supplier identity and fulfilment terms, build a basket, request a quote, check out, track delivery, reorder, rate eligible completed orders and request support.
- **Supply and distribution engine (Twiga-style operating model):** aggregate demand, source from verified suppliers, issue RFQs, compare landed cost, allocate stock, create controlled purchase orders, receive and inspect goods, trace lots, consolidate orders and dispatch eligible deliveries.
- **JATA-owned identity:** original JATA FOODS brand, interface, content, components and workflows. Do not reproduce Jumia/Twiga trademarks, logos, assets, copy, source code or distinctive page designs.

## Operating actors and boundaries
1. **Retail/business buyer:** searches, builds a basket, requests a quote, confirms quantities/substitutions/fees and tracks own orders only.
2. **Supplier/vendor:** applies, submits verified business/product/stock/price information, responds to RFQs, acknowledges approved POs and updates fulfilment. Supplier cannot approve its own verification or alter a confirmed buyer order.
3. **JATA procurement:** verifies suppliers, compares offers and landed cost, drafts RFQs/POs and escalates commitments above approved limits.
4. **Warehouse/quality:** receives stock, records lot/batch/expiry/temperature, inspects, quarantines and releases eligible goods.
5. **Delivery partner:** receives eligible dispatch offers, accepts/rejects, confirms pickup/dropoff and submits proof. Activation and payouts remain human-controlled.
6. **Operations/support:** handles exceptions, complaints, returns, cancellations and human handoff under role permissions.
7. **Finance:** reconciles verified payment events and operational balances; no payout authority is implied by ordinary staff roles.
8. **Owner/security/auditor:** controls activation, sensitive approvals, access policy and independent audit.

## One canonical order lifecycle
Discovery/search → basket or RFQ → price/availability validation → buyer confirmation → order creation → supply allocation → procurement/stock reservation → receiving/quality (where required) → pick/pack → payment verification → dispatch assignment → proof of delivery → completion → feedback/reorder.

- A quote is not an order; a basket is not a commitment.
- Supplier offer, available stock, customer price and delivery estimate must have source, timestamp and validity.
- The system must not mark an order paid based on screenshots or customer claims.
- Material substitutions, changed totals, split fulfilment, delivery fees and time windows require buyer approval.
- A supplier PO or driver job is not sent/committed until deterministic policy and required human approval pass.
- All state changes are allowlisted, idempotent, audited and tenant-scoped.

## Marketplace capabilities to implement
### Buyer discovery
- Search by product, category, supplier, brand/specification, pack size and service area.
- Category pages and original JATA product cards with verified imagery, unit, pack/weight, freshness/storage status, price basis, minimum quantity, availability and delivery terms.
- Filters for poultry, eggs, pantry, kitchen consumables and hospitality bundles.
- Buyer-specific pricing and quote-only products; no false stock, rating, scarcity or discount claims.
- Saved baskets, favourites, repeat orders and business purchase-order references.

### Seller and supplier marketplace
- Supplier profile and verification state; only approved/limited-approved suppliers can publish eligible offers.
- Supplier offers are distinct from canonical products and include supplier SKU, unit cost, available quantity, minimum order, lead time, region, fulfilment mode, cold-chain capability and price validity.
- Internal ranking uses transparent landed-cost, quality, freshness, reliability, capacity and route criteria. No opaque automated exclusion.
- Public-facing ratings/reviews only after a verified eligible transaction and moderation policy; do not fabricate seed reviews.

### Checkout and fulfilment
- Basket validation against live-enough approved price/stock records.
- Fulfilment choices: JATA stock, supplier-direct, cross-dock or approved partner hub.
- Clear item subtotal, delivery fee, taxes where applicable, discounts and final total in KES.
- Buyer confirmation and idempotent order creation.
- Payment intent and provider verification separated from order creation.
- Delivery tracking and exception states with customer-visible status.

### Growth and retention
- WhatsApp-first onboarding, order confirmation, support, tracking, reorder and consent-aware reminders.
- Optional web marketplace as a discovery/checkout companion; WhatsApp remains a primary conversational channel.
- Referrals and promotions only with approved terms, consent, fraud controls and margin checks.

## Core technical architecture
- Keep canonical Product separate from SupplierProduct offers and buyer-specific ProductPrice.
- Reuse existing Buyer, Supplier, Quote, CustomerOrder, OrderLine, PurchaseOrder, StockLot, Delivery, Payment, MessagingConsent, AuditEvent, IdempotencyRecord and OutboxEvent models where fit is proven.
- Add schema only when a concrete use case requires it; version and review migrations before any persistent database application.
- Implement server-side services first, then authenticated route handlers, then user interfaces and channel adapters.
- Enforce tenant scoping and role permissions in the service/data layer, not only in UI.
- Use outbox-driven, idempotent integrations for WhatsApp, payment webhooks, supplier notifications and delivery dispatch.
- Keep provider interfaces mocked in CI. Real Meta, Paystack, supplier, courier and geolocation operations stay disabled until verified and explicitly authorized.

## Delivery sequence
1. Finish staff HTTP auth boundary: origin/CSRF policy, trusted proxy/IP contract, secure cookie, server-side session resolution and revocation, route tests.
2. Implement authenticated marketplace read services: category/search, canonical product plus approved offers, price/stock provenance and buyer scope.
3. Implement buyer basket and quote/order confirmation with transactional persistence, idempotency and audit.
4. Implement supplier application/review and supplier offer updates; supplier publication remains approval-gated.
5. Implement Supply Link sourcing and RFQ/PO workflows, with human approval for supplier commitments.
6. Implement inventory receiving, lot traceability, quarantine/FEFO and fulfilment allocation.
7. Implement delivery partner application/review, dispatch matching and proof-of-delivery using mock transport first.
8. Implement WhatsApp adapter, payment sandbox lifecycle, webhooks, reconciliation and consent-aware notifications.
9. Add analytics, forecasting, supplier scorecards and delivery economics after reliable event data exists.

## Acceptance gates
- Tests prove tenant isolation, role separation, idempotency, order state transitions, price/stock validation, substitution consent and audit coverage.
- No provider call occurs in unit/integration tests unless a mock is explicitly injected.
- No public supplier/driver activation, supplier PO transmission, live WhatsApp message, live charge, payout, production migration or deployment without explicit owner approval.
- Do not call the marketplace operationally complete based on static pages, mocked data or documentation.
