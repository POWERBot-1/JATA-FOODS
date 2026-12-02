# Phase 26C — buyer organization provisioning and approval

**Status:** implementation on a draft branch; CI verification pending.
**Parent:** Phase 26B PR #35.
**Production activation:** NOT AUTHORIZED. No migration, production grant, provider callback, customer session, WhatsApp, payment, order, stock reservation, deployment or merge is performed.

## Implemented

- Adds a dedicated `BUYER_MEMBER_MANAGE` staff commerce capability. It is distinct from supplier membership, procurement and general staff role labels.
- Adds owner-governed buyer organization provisioning through a staff-only API.
- Provisioning requires a pre-existing ACTIVE CUSTOMER principal with at least one existing verified immutable external identity mapping whose exact issuer is present in the server-only `CUSTOMER_IDENTITY_TRUSTED_ISSUERS` allow-list. An empty allow-list denies all provisioning and approval. The service cannot create a principal, identity mapping or session.
- Provisioning creates a PENDING Buyer, PENDING CommerceTenant and PENDING BUYER_ADMIN membership with **zero capabilities**.
- Requires an active OWNER staff session, recent MFA, explicit `BUYER_MEMBER_MANAGE` capability, trusted request origin and a bounded idempotency key.
- Idempotency records prevent duplicate organization creation on request retries and reject reuse of the same key with different request data.
- Adds an OWNER approval operation that locks and revalidates the buyer, tenant and first-admin principal in one serializable transaction. It requires a non-empty approval reference and explicit allow-listed buyer capabilities, then activates the buyer, tenant and membership atomically with audit. At this phase, the only grantable capability is `CATALOGUE_READ`; cart, quote, order, site-management and purchase-approval capabilities are rejected until separate tenant and transaction isolation gates pass.
- Adds a staff review API. The review queue is owner-only because it contains buyer tax identifiers and principal identifiers.
- Adds unit tests for invalid input and capability rejection.

## Important authority distinction

A verified external identity mapping establishes that an authentication identity was verified at some earlier point; it does not establish current proof of business ownership. Provisioning is pending and grants no buyer capability. Activation is a separate explicit OWNER decision and must be supported by independent business verification evidence recorded under the approval reference.

No automatic first-business bootstrap, email/phone matching, contact approver matching, customer self-registration, or implicit membership approval exists. A customer with a valid login but no ACTIVE membership remains unable to read or mutate buyer-scoped resources.

## Required operational setup before this can run

1. Review and apply the SQL in `prisma/review-only/buyer-member-manage-capability.sql` only through a separately approved production migration process. It is not applied by this PR.
2. Grant `BUYER_MEMBER_MANAGE` only to the sole authorized OWNER through the existing staff capability governance workflow; do not infer it from the OWNER role.
3. Configure `CUSTOMER_IDENTITY_TRUSTED_ISSUERS` only after an identity provider is formally approved and its server-side assertion verifier is implemented. Verify the customer principal and provider identity through that provider. This PR does not implement Cognito/OIDC or enable email OTP.
4. Independently verify the legal business and first administrator. The approval reference must identify the evidence and review record; it is not itself evidence verification.
5. Complete tenant/RLS and legacy order/cart isolation review before granting transaction capabilities such as `CART_CHANGE`, `ORDER_SUBMIT` or `PURCHASE_APPROVE`.

## Endpoints

- `GET /api/staff/buyer-organizations`: owner-only pending organization review queue.
- `POST /api/staff/buyer-organizations`: create pending organization; requires `principalId`, `legalName`, `businessType`, `idempotencyKey`, optional `tradingName` and `taxId`.
- `PATCH /api/staff/buyer-organizations`: approve pending organization; requires `buyerId`, `tenantId`, `membershipId`, `approvalRef`, and explicit capability array.

All routes require a verified staff session and trusted origin. The service independently checks the current database grant, OWNER role, recent MFA and current staff session/version under transaction locks.

## Verification and release gates

- CI must validate generated Prisma types, schema, typecheck, lint, tests and production build against the exact PR head.
- Disposable integration tests must exercise idempotency races, forged/inactive principals, revoked identity mappings, missing OWNER grant, stale/revoked MFA session, tenant mismatch, expired/duplicate membership, and rollback on partial activation.
- Production migration and capability grant remain NOT APPLIED.
- Customer OIDC callback, customer session issuance, principal creation, business proofing, independent evidence custody, tenant RLS enforcement, cart/checkout/order, payment and provider activation remain NOT IMPLEMENTED / BLOCKED.
