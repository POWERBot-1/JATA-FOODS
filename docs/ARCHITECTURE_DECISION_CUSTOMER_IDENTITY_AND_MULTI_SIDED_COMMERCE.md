# Architecture decision: JATA FOODS identity and multi-sided commerce

**Status:** OWNER-DIRECTED ARCHITECTURE BASELINE — implementation contract only
**Date:** 2026-11-30
**Activation:** DISABLED. This decision does not provision credentials, create a production migration, enable ordering, contact a provider, or authorize deployment.

## 1. Product model

JATA FOODS combines three complementary operating models:
- **Twiga Foods — managed B2B supply network:** verified business buyers, approved suppliers, structured wholesale catalogue, negotiated/contract pricing, procurement, receiving, batch/expiry and quality controls.
- **Jumia — multi-seller commerce marketplace:** discoverable catalogue, category/search, product detail, seller/fulfilment attribution, transparent price and availability, basket, order lifecycle and support.
- **Uber — real-time fulfilment orchestration:** eligible delivery partners and drivers, dispatch offers, acceptance races, pickup, status, proof of delivery, exception/return handling and service-zone controls.

JATA is the marketplace operator and orchestration layer. It does not assume every item is JATA-owned stock: each offer identifies its seller/supplier and fulfilment mode (JATA stock, supplier-direct, cross-dock or partner hub). Availability is not promised until the source and fulfilment entitlement are checked.

## 2. One identity authority; distinct business authority

Adopt a provider-neutral, server-side identity boundary. The first production candidate is a managed OpenID Connect (OIDC) identity provider with verified phone-based passwordless authentication suitable for Kenyan numbers, with email as a secondary recovery/contact channel. Provider selection/configuration remains a separate owner-approved procurement/security decision. Do not build a home-grown OTP issuer or treat an inbound WhatsApp sender as a login assertion.

The provider must validate issuer, audience, signature, nonce/challenge, expiry and replay protections. JATA stores only the immutable mapping (issuer, subject) to an internal principal; never use a phone number, email, WhatsApp ID or buyer/contact ID as the principal key. Store only a high-entropy opaque session-token digest server-side. Session cookies are Secure, HttpOnly, SameSite=Lax/Strict as compatible, narrowly scoped, rotated on authentication/recovery and revocable. Enforce origin/CSRF checks, rate limits, short session lifetimes, audit and privacy/retention controls.

Authentication proves control of an identity credential. It does not prove that a person represents a business, owns a buyer account, may approve purchases, or may act for a supplier or delivery partner. These are separate, explicit authority grants.

### Principal classes

One principal can have multiple independently approved memberships, but permissions never flow between them:
- Customer principal: retail buyer or representative of a business buyer.
- Supplier principal: representative of a supplier organization.
- Delivery principal: driver or delivery-partner dispatcher.
- Staff principal: JATA employee/contractor under existing staff RBAC and MFA.

Do not reuse staff sessions for buyers, buyer sessions for suppliers, or delivery grants as general application tenancy.

### Buyer organization and membership

A buyer organization remains the commercial account. A principal joins it only through an explicit membership with status, validity, version, approval provenance and scoped capabilities. Suggested capabilities: CATALOGUE_READ, CART_READ, CART_CHANGE, QUOTE_REQUEST, ORDER_SUBMIT, ORDER_READ, SITE_MANAGE, BUYER_MEMBER_MANAGE and PURCHASE_APPROVE. Role templates (BUYER_ADMIN, BUYER_BUYER, BUYER_APPROVER) are least-privilege presets, not substitutes for server-side authorization. Purchase approval is not implied by registration or the legacy contact isApprover flag.

A new business account starts PENDING. An independently authenticated representative submits registration/evidence; a separately authorized JATA reviewer verifies business and representative authority. JATA staff approval activates the buyer account. The first buyer administrator is bound through a separately recorded approval. Further members are invited by an active buyer administrator and accept using their own verified identity; elevated approval capability requires explicit buyer-owner approval and audit. High-risk recovery or ownership transfer requires independent review and dual control. Phone OTP alone never proves company authority.

Individual retail customers may use a personal buyer account with their own verified principal. They do not receive business purchasing, supplier, staff or delivery capabilities.

### Supplier and delivery authority

Supplier onboarding is an application/review workflow, not automatic access from phone verification. Supplier principals are explicitly linked to an approved supplier organization and granted only supplier catalogue/offer/order-fulfilment capabilities. Offers remain unpublished until supplier approval and required food-safety evidence are current.

Driver identity, partner affiliation, vehicle/food-handling eligibility and operating-zone approval are distinct checks. A verified driver sees only dispatch offers explicitly assigned to their eligible partner/driver scope. Location data is collected only for an authorized active delivery under a retention policy. Dispatch acceptance is transactional and single-winner; AI/ranking may recommend candidates but cannot override eligibility.

## 3. Multi-tenant data ownership and inventory

Do not retrofit a guessed tenantId onto current global product/stock tables. Distinguish: (1) canonical marketplace SKU/product definition; (2) seller ownership (JATA or approved supplier); (3) seller offer (seller SKU, price, minimum quantity, validity, service area and availability); (4) physical stock owner/custodian; (5) inventory location, lot/batch, quality/quarantine, expiry and movement ledger; and (6) buyer entitlement (public offer, contract price, buyer restriction or service-zone eligibility).

Every offer and stock source has explicit owner/custodian and fulfilment rights. Supplier stock is not JATA-owned merely because it is listed. JATA stock is tied to a JATA-controlled location and auditable movements. Cross-dock and partner-hub fulfilment identifies custody transitions. Allocation is FEFO where suitable, respecting quarantine, recall, expiry, cold-chain and quality state.

Use composite keys/foreign keys to keep tenant/seller/resource scope consistent. Protected reads and writes are authorized server-side and enforced by a least-privilege database runtime role with forced RLS or independently reviewed equivalent. Runtime must not own protected tables, be superuser or have BYPASSRLS. Bind authenticated identity and resolved membership only inside a transaction using a trusted server-side mechanism; caller-provided tenant headers, query parameters, custom settings or cart IDs are never authority. Test pool context leakage, direct SQL, missing/forged context, privilege escalation, cross-tenant references, concurrent membership revocation and stock races.

## 4. Shared commerce core; two native channels

Both channels use the same domain services and durable records. Channel-specific UI/adapters never contain independent price, stock, order or payment rules.

### Website storefront

Public browsing/search/product pages are read-only until a real customer session and applicable buyer membership are resolved. Authenticated customers can create a server-owned cart, request a quote, confirm a server-calculated order, select an eligible delivery site/window and track that order. Every operation rechecks principal, membership, capability, account status, price validity, seller/stock entitlement and service zone. No client-supplied total or buyer ID is trusted.

### Official WhatsApp storefront

Use only Meta's official WhatsApp Business Platform Cloud API, with verified webhook signatures, raw-body validation, event deduplication, replay protection and an outbound transactional outbox. Link a WhatsApp conversation to an existing principal only after an explicit account-linking challenge through the authenticated account flow; phone/contact matching is not enough. A linked conversation is a channel, not a bearer credential. Sensitive actions require step-up authentication through a secure link/session. The same cart/order services and authorization checks apply as the website. Respect consent, template and customer-service-window rules. Provider onboarding/live sends remain disabled until explicitly approved.

## 5. Commerce lifecycle

1. Discover canonical products and seller offers; expose seller, unit, minimum quantity, price validity, stock confidence and fulfilment mode.
2. Build a customer-owned cart with idempotent line changes; adding to cart does not reserve inventory.
3. Generate a time-bounded quote from server-side price/availability rules; identify substitutions, seller splits, fees and delivery estimate.
4. On customer confirmation, atomically create the order and idempotent reservation requests. Revalidate price, membership, service zone, stock and seller approval.
5. Payment intent is separate from order confirmation. Only a verified signed provider event plus server-side provider verification can mark payment successful. Screenshots/chat statements are not payment evidence.
6. Supplier procurement and purchase orders are separate approval-controlled transactions. No AI agent commits spend or changes supplier bank details.
7. Dispatch only after order/payment/fulfilment policy gates. Candidate ranking is advisory; eligibility and acceptance are deterministic and transactional.
8. Pickup, route/status events and proof of delivery record actor, timestamp and provenance. Failed delivery, returns, refunds and disputes use explicit workflows and human approval where required.
9. Support, reorder and follow-up use consent-aware channels, scoped order access and audit.

## 6. AI role

AI is assistive, never an authority source. It may interpret English/Kiswahili/Sheng requests, search approved catalogue data, explain alternatives, draft baskets, summarize supplier quotes, forecast demand, recommend replenishment and rank eligible delivery candidates. Deterministic tools own product IDs, prices, stock, totals, eligibility and state changes. The customer confirms the exact basket/quote; a human approves supplier activation, procurement commitments above approved limits, refunds, payouts, account ownership changes, quality overrides and production controls. Customer/supplier/driver prompt content is untrusted. No AI tool grants roles, approves identity, bypasses consent, marks payments paid or deploys/activates providers.

## 7. Delivery sequence

Build incrementally on the current branch; preserve existing work and keep PR #30 OPEN/DRAFT.
- **A — Architecture contracts (this decision):** principal classes, buyer membership, provider boundary, tenant/resource ownership and channel parity.
- **B — Domain and schema design:** reviewed additive schema for principal/provider-subject mapping, sessions, buyer memberships/invitations, seller offers, stock ownership and tenant-scoped cart; no production migration.
- **C — Security implementation:** provider adapter contract plus non-production stub, session issuance/revocation, membership authorization service, database roles/RLS design, audit and threat model. Stub must never authenticate real users or enable protected operations.
- **D — Shared customer commerce:** server-owned cart, quote and order services; idempotency and transactional inventory reservations; disabled behind default-OFF flags until tests and review.
- **E — Native channels:** website journey and official WhatsApp webhook/conversation linking/outbox using the same services.
- **F — Marketplace operations:** supplier approval/offers/RFQ/procurement; lot-based inventory/quality; delivery partner/driver dispatch and tracking.
- **G — Payments and pilot gates:** provider sandbox lifecycle/reconciliation, operational runbooks, food-safety/legal/privacy review and owner approval.

Each increment states PASS/FAIL/BLOCKED/NOT TESTED, includes exact files/commits and rollback plan. GitHub Actions is the verification source. Implementation-first means no claim of test success until workflow results are available.

## 8. Explicit non-authorization

This decision does not authorize choosing/purchasing/connecting an identity vendor; sending OTPs or WhatsApp messages; Meta Business verification or phone-number migration; collecting new identity documents; creating/migrating production database objects; enabling production RLS; changing payment credentials or collecting live payments; supplier/driver activation; procurement spend; customer order acceptance; production feature flags; deployment; or merging PR #30.

All live integrations and commerce activation remain OFF until the owner explicitly approves the relevant provider/account and independent security, operational and legal gates pass.
