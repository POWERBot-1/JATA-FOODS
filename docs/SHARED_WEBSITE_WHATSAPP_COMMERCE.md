# Shared website and WhatsApp commerce channel

**Status: draft implementation; feature flag default OFF; not deployed. CI and independent security review are release gates.**

## Purpose

The website and official WhatsApp channel must use the same catalogue, cart, quote and order rules. This increment adds a shared application-service layer without creating a second commerce backend and without enabling live WhatsApp, payment, order, reservation, dispatch or deployment behavior.

## Authority model

- Website access still requires the existing opaque customer session and a current, approved buyer membership. `lockBuyerAuthorization` remains the authority check.
- WhatsApp access requires an existing, unrevoked `CommerceWhatsAppIdentity` created by the separately reviewed signed-link flow. A phone number, `BuyerContact`, consent row or `isApprover` flag is never authority by itself.
- The linked principal is locked against the same `CommercePrincipal`, `CommerceTenant`/`Buyer`, and `BuyerMembership` rows as the website. The membership must be active, approved, unexpired, and explicitly grant the requested capability.
- Exactly one eligible tenant membership may be resolved for a WhatsApp command. Zero or multiple eligible tenants fail closed to the secure website flow; the sender cannot choose a tenant in message text.
- No synthetic session, role, version, approval reference, or capability is created for WhatsApp.

## Channel policy

`SHARED_COMMERCE_CHANNELS_ENABLED` is the single default-OFF switch for this adapter. It does not enable Meta, outbound messages, payments, or any provider.

| Capability | Website session | Linked WhatsApp |
| --- | --- | --- |
| `CATALOGUE_READ` | Allowed with membership | Allowed with membership + consent |
| `CART_READ` | Allowed with membership | Allowed with membership + consent |
| `ORDER_READ` | Allowed with membership | Allowed with membership + consent |
| `CART_CHANGE`, `QUOTE_REQUEST`, `ORDER_SUBMIT`, `SITE_MANAGE`, `PURCHASE_APPROVE`, `BUYER_MEMBER_MANAGE` | Existing website route/service rules | **Blocked — secure website step-up required** |

Consent is checked inside the same transaction as the read. Address-level opt-out always wins. Any `REVOKED` WhatsApp consent for the address, or missing `GRANTED` consent for the resolved buyer, fails closed. No outbound WhatsApp message is sent by these services.

## Commands

Deterministic, bounded commands only:

- `CATALOG [search]`
- `CART`
- `ORDERS`
- `ORDER <order-number>`

`ADD`, `SITES`, `QUOTE`, `ACCEPT ...`, and `CHECKOUT` return a step-up instruction and never mutate state. Unsupported or ambiguous text is not interpreted as authority.

## Shared code paths

- `lib/services/commerce-channel.ts`: channel actor resolution, capability policy, shared catalogue/cart/order/quote reads.
- `lib/services/whatsapp-shared-commerce.ts`: bounded command parser and response formatting.
- `lib/services/process-whatsapp-inbound-message.ts`: opt-in hook into the existing serialized inbound transaction; default behavior remains the existing safe handoff.
- `lib/services/buyer-authorization-transaction.ts`: shared membership lock for both session and non-session principals.
- `lib/services/marketplace-catalogue.ts`, `customer-buyer-cart.ts`, `customer-buyer-quote-requests.ts`, `customer-buyer-orders.ts`: one query/mapping path per read model.

No schema change, migration, new role, RLS policy, HTTP route, provider activation, or outbound send is part of this increment.

## Validation and evidence requirements

The GitHub Actions `CI` workflow is the authoritative automated gate for this branch. It must complete successfully against the exact PR head SHA, not merely a parent commit or the original source branch. The workflow includes:

1. Dependency installation and the high/critical npm audit gate.
2. Prisma schema validation and client generation.
3. Disposable PostgreSQL database setup and schema push.
4. TypeScript typecheck and lint.
5. Full Vitest suite, including disposable PostgreSQL integration tests and configured concurrency/replay stress repetitions.
6. Build and marketplace smoke test against disposable data.

A green check on a different SHA does not satisfy this gate. Record the exact tested SHA and workflow URL in the PR. If GitHub reports no run for the current head, validation is **NOT VERIFIED**; do not infer that tests passed from source inspection or a prior branch run.

With the shared flag explicitly enabled only in synthetic tests, integration coverage must establish:

- Website and WhatsApp resolve the same buyer-scoped catalogue and cart.
- Website and WhatsApp return the same order tracking data.
- WhatsApp reads are refused after buyer-consent revocation or address-level opt-out.
- A second eligible tenant causes fail-closed behavior rather than tenant selection.
- `ADD`, `SITES`, `QUOTE`, `ACCEPT`, and `CHECKOUT` do not create carts, quote requests, orders, stock movements, reservations, or payments.
- Existing WhatsApp acceptance, webhook, serialization, and default-off handoff tests continue to pass.

These tests use synthetic data only. They do not establish Meta ownership, real customer identity, production database privileges, or deployment readiness.

## Remaining gates

Exact-head CI pass; independent security review; production migration/RLS/role design; customer provisioning and recovery; consent and retention operations; real Meta test-recipient validation; outbound transport and templates; explicit owner approval; deployment and monitoring. Keep all live providers, payment, reservation, procurement, and dispatch disabled.
