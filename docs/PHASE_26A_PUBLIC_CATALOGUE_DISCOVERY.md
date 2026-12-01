# Phase 26A — public catalogue discovery

**Status:** implementation on a draft branch; CI verification pending. Public browsing only.
**Parent:** Phase 25 supplier onboarding and catalogue publication, PR #33.
**Activation:** no customer account provisioning, cart, checkout, order, payment, WhatsApp send, stock reservation, supplier commitment, dispatch, production migration or deployment is enabled.

## Delivered in this increment

- Added a public category-discovery query that returns only categories with at least one currently active product, a valid public standard price, and an eligible fulfilment source.
- The category query uses the same publication boundaries as the public catalogue: active product, active/current standard price, and either an approved supplier offer with a current price validity window or available, unexpired JATA-owned stock at an active location.
- Added a category selector to the public catalogue. Search and category filters can be combined; pagination preserves both filters; a clear-filters link resets them.
- Category values are bounded and the category list is loaded from the database. No category names or availability are fabricated when the catalogue database is unavailable.
- Added service tests for public category filtering and invalid timestamps.

## Security and commerce boundary retained

- The public catalogue exposes standard published prices only. It does not accept caller-supplied buyer scope, expose buyer-specific prices, supplier acquisition costs, private supplier contact data or stock quantities.
- A listing or fulfilment source is not a stock reservation, purchase commitment, or guaranteed availability.
- Product photography remains editorial and is not represented as a verified SKU or supplier image.
- No add-to-cart or checkout action has been added. `lib/services/customer-cart.ts` remains fail-closed because there is no production-authoritative buyer principal, approved buyer membership lifecycle, tenant-scoped cart ownership, or production-enforced inventory entitlement.
- Email authentication currently verifies only an existing identity mapping; it does not create/activate a customer principal or buyer membership. A verified email or WhatsApp channel is not business purchasing authority.
- `convertAcceptedQuoteToOrder` remains disabled. A supplied buyer ID or quote ID is not authority to create an order.
- No production schema migration was added or applied. No provider credentials or live-mode flags were changed.

## Required gates before customer ordering

1. Owner-approved customer identity provider/proofing and recovery policy; verified immutable principal binding.
2. Independently reviewed buyer organization approval, first administrator binding, member invitation/acceptance, capability grants and revocation.
3. Database-enforced tenant and inventory ownership/entitlement model, least-privilege roles and forced RLS or equivalent, including connection-pool context isolation and direct-SQL adversarial tests.
4. Explicit shared-cart policy, transactional authorization and revocation revalidation, idempotency, concurrency and stock reservation rules.
5. Independent security review, owner-approved production migration and rollback plan.
6. Only after these gates: authenticated customer cart, order submission, staff order operations, then separate sandbox payment and approved provider integrations.

## Verification

GitHub Actions for this branch is the source of truth for typecheck, lint, tests, build and disposable marketplace smoke tests. Until the workflow completes successfully, these gates are **NOT TESTED / PENDING**. CI success is not production security approval or production release authorization.
