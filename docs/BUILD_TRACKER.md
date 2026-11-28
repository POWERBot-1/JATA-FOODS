# JATA FOODS build tracker

Standalone repository: `POWERBot-1/JATA-FOODS`

## Engineering branches
- Phase 0: `build/phase-0-foundation`
- Phase 1: `build/phase-1-twiga-distribution-foundation`
- Phase 2: `build/phase-2-commerce-data-foundation`
- Phase 3: `build/phase-3-order-supply-domain-services`
- Phase 4: `build/phase-4-catalogue-buyer-quotes`
- Phase 5: `build/phase-5-transactional-quote-persistence`
- Phase 6: `build/phase-6-authorization-foundation`
- Phase 7: `build/phase-7-server-session-foundation`
- Phase 8: `build/phase-8-auth-crypto-primitives`
- Phase 9: `build/phase-9-auth-replay-rate-limits`
- Phase 10: `build/phase-10-auth-postgres-integration`
- Phase 11: `build/phase-11-owner-bootstrap-foundation`

## Phase 0 — repository and governance
- [x] Independent JATA FOODS repository established.
- [x] Product boundary and sandbox-first governance documented.
- [x] JATA FOODS has no JATA AFTERCALL source-code dependency.
- [ ] Verify WhatsApp Business Account/number ownership and Cloud API credentials.
- [ ] Verify Paystack merchant/Till mapping and supported checkout/API flow.

## Phase 1 — distribution foundation
- [x] Next.js App Router, React and TypeScript skeleton.
- [x] Original responsive JATA FOODS landing page.
- [x] CI install, typecheck, lint and build.
- [x] Twiga-style demand aggregation, multi-source procurement, RFQs, hybrid fulfilment, cross-dock, traceability and route-economics model.
- [ ] Review and merge stacked PRs only after full-chain acceptance.

## Phase 2 — commerce data model
- [x] Prisma schema for staff, buyers, suppliers, catalogue, quotes, orders, procurement, inventory lots/movements, deliveries, payments, consent, audit, idempotency and outbox.
- [x] Placeholder-only `.env.example`.
- [x] Prisma validation in CI.
- [ ] Generate and review a versioned migration against a disposable database.
- [ ] Add database recovery and migration rollback evidence.

## Phase 3 — pure domain services
- [x] Order state-transition allowlist.
- [x] Integer minor-unit money calculations.
- [x] Deterministic supplier-offer ranking.
- [x] Unit tests.
- [ ] Wire domain services to authenticated routes and database transactions.

## Phase 4 — catalogue and buyer quotes
- [x] Buyer-specific and standard price records.
- [x] Active buyer/product, KES currency, minimum quantity and price-validity checks.
- [x] Integer minor-unit quote totals, discount bounds and quote expiry.
- [x] Unit tests and CI PASS (run 46151529523).

## Phase 5 — transactional quote persistence
- [x] Persist quote and quote lines in a Serializable Prisma transaction.
- [x] Persist audit event and idempotency response atomically.
- [x] SHA-256 request fingerprint and conflict handling for idempotency keys.
- [x] Disposable PostgreSQL 16 CI service and Prisma schema push.
- [x] Integration tests: commit, rollback on audit failure, matching replay and conflicting request.
- [x] Full PostgreSQL CI PASS (run 46153410351).
- [ ] Versioned migration generation/review; do not apply to persistent databases without approval.

## Phase 6 — authorization foundation
- [x] Explicit permission allowlists for OWNER, SECURITY, OPERATIONS, PROCUREMENT, FINANCE, SUPPORT and AUDITOR.
- [x] Fail-closed authenticated + ACTIVE + MFA-verified staff policy.
- [x] Buyer self-record read scope; no buyer self-service write authority.
- [x] Payout/disbursement excluded from ordinary RBAC.
- [x] Unit tests for role separation, inactive sessions, MFA and buyer scope.
- [ ] Authentication provider, cryptographic server-side sessions and MFA challenge.
- [ ] Owner-only initial bootstrap; no self-service elevation and no AI owner authority.
- [ ] API route integration, CSRF/origin controls, request validation, rate limits and route-level authorization tests.

## Phase 7 — server-side session persistence
- [x] Staff session records with random opaque bearer token digests (SHA-256 only stored).
- [x] Eight-hour absolute expiry, revocation and active-account checks.
- [x] Session issuance gated by recent MFA verification and enrolled/verified MFA credential state.
- [x] Unit tests for token hashing and MFA freshness window.
- [x] MFA credential storage schema scaffold with explicit encrypted-secret/key-version fields.
- [ ] Implement password credential verification with a reviewed password-hashing scheme.
- [ ] Implement TOTP enrolment and challenge verification, backup-code hashing and encryption-key management.
- [ ] Implement owner-only first-user bootstrap and staff invitation lifecycle.
- [ ] Integrate Secure/HttpOnly/SameSite cookies, CSRF/origin protection and login/logout routes.
- [ ] Add PostgreSQL integration tests for session issue, expiry, revocation and staff suspension.
- [ ] Generate/review versioned schema migration; no persistent DB apply without approval.

## Phase 8 — authentication cryptographic primitives
- [x] Scrypt password hash/verify primitive with bounded input and encoded work parameters.
- [x] RFC 6238 TOTP secret generation and verification with ±1 time-step window.
- [x] AES-256-GCM MFA secret envelope with key-version identifier.
- [x] Unit tests for password verification, RFC vector, TOTP and authenticated encryption.
- [x] Add an atomic TOTP moving-counter compare-and-set replay guard.
- [x] Add database-backed keyed-hash rate-limit buckets (5 failed attempts / 15-minute window; 15-minute lockout), scoped separately by account and IP.
- [ ] Add disposable-PostgreSQL concurrency tests for simultaneous TOTP replay and rate-limit upsert/lockout boundaries.
- [ ] Wire both account and IP buckets into the eventual login handler; no login handler exists yet.
- [ ] Integrate key management, rotation and operational recovery procedures.
- [ ] Add secure login/enrolment/change-password/recovery routes and browser-safe session cookies.
- [ ] Implement owner-only bootstrap and staff invitation lifecycle.
- [ ] Full PostgreSQL integration tests for authentication and session lifecycle.

## Remaining product build
- [ ] Persisted catalogue, buyer profiles, consent, basket and order workflows.
- [ ] WhatsApp menu, order parsing, confirmation and status using mock transport first.
- [ ] Supplier acquisition, verification, catalogue/stock updates and RFQs.
- [ ] Supply-link matching, procurement drafts, inventory, hubs, batch/expiry and FEFO.
- [ ] Driver/carrier onboarding, eligibility, dispatch and proof of delivery (mock first).
- [ ] Paystack sandbox lifecycle, webhook signature verification and reconciliation.
- [ ] Reorders, feedback, referrals, opt-out and WhatsApp template controls.
- [ ] Analytics, forecasting, supplier performance, route density and contribution margin.
- [ ] Regional pilot readiness: security, food safety, compliance and operations.

## Twiga-style operating principles
- Demand-led procurement and pooled buying.
- Multi-source supplier acquisition with human verification.
- RFQs, landed-cost comparison and supplier scorecards.
- Hybrid fulfilment: JATA-held stock, supplier-direct and cross-dock/partner hubs.
- Lot/batch traceability, receiving checks, FEFO/FIFO, quarantine and recall controls.
- Route-aware delivery, cold-chain eligibility and on-time/in-full measurement.
- Contribution margin per delivered order, not GMV-only growth.
- Start in one verified service zone; no premature nationwide warehouse/fleet build.

## Release and authority gates
- All feature flags default OFF.
- No production secrets or real customer data in code or CI.
- No live WhatsApp sends, charges, payouts, supplier commitments, persistent DB migrations or deployment without explicit owner approval.
- Human approval required for supplier/driver activation, contracts, credit, refunds, payouts, food-safety exceptions and production enablement.
- Till ID is not an API credential; payment verification must be server-side.
- Human approval is required for financial actions; no AI owner authority.
- A documentation/UI scaffold is not a functioning commerce system. Mark a domain complete only with implementation and test evidence.


## Phase 9 — authentication replay and rate-limit persistence
- [x] TOTP verification can return the matched 30-second moving counter without exposing the secret.
- [x] MFA credential schema stores the last accepted TOTP counter.
- [x] Conditional database update prevents an already accepted counter from being accepted again, including concurrent requests at the database statement level.
- [x] Database-backed rate-limit bucket stores only HMAC-SHA256 identity digests; raw account identifiers and IP addresses are not persisted.
- [x] Atomic PostgreSQL upsert applies a 5-failure threshold, 15-minute window and 15-minute lockout.
- [x] Service contract tests cover matching, compare-and-set outcomes, SQL upsert shape, and keyed identity separation.
- [x] Full disposable-PostgreSQL integration/concurrency tests and CI validation (Phase 10; GitHub Actions run 46155634397).
- [ ] Login route integration, generic response behavior, CSRF/origin checks, and secure cookies remain unimplemented.
- [ ] Configure a dedicated `AUTH_RATE_LIMIT_PEPPER` through the secret manager before any runtime use; no value belongs in source control.
- [ ] Expired rate-limit bucket retention/cleanup policy remains to be implemented before production use.


## Phase 10 — authentication PostgreSQL integration coverage
- [x] Correct six-digit TOTP input validation to reject malformed codes while accepting RFC-compatible six-digit values.
- [x] Add disposable-PostgreSQL integration coverage for concurrent TOTP replay consumption (exactly one winner).
- [x] Add PostgreSQL lockout boundary and expired-window reset coverage.
- [x] Add concurrent rate-limit upsert coverage and verify no lost increments.
- [x] Full CI PASS: PostgreSQL schema validation, Prisma generation, disposable database push, TypeScript, ESLint, unit/integration tests and production build (run 46155634397).
- [ ] Login/enrolment routes, CSRF/origin checks, cookies, owner bootstrap and key-management operations remain separate gated work.


## Phase 11 — initial owner bootstrap foundation
- [x] Add a singleton database record to prevent repeat initial-owner bootstrap.
- [x] Add a server-only password hash field; persist only the scrypt hash.
- [x] Implement timing-safe comparison of a secret-manager-provided bootstrap token (minimum 32 bytes).
- [x] Create the first OWNER only as PENDING with MFA enforced; do not create a session or activate access.
- [x] Record a bootstrap audit event without storing the bootstrap token or plaintext password.
- [x] Add PostgreSQL integration coverage for invalid token, successful bootstrap, password hash verification and repeat-bootstrap rejection.
- [x] Full CI PASS: PostgreSQL schema validation, Prisma generation, disposable DB push, TypeScript, lint, integration/unit tests and production build (run 46156009680).
- [ ] No public bootstrap route, login route, MFA enrolment route, session cookie or account activation in this phase.
- [ ] No production migration or secret configuration; owner must approve persistent database changes and secret provisioning.


## Phase 12 — staff TOTP MFA enrolment and verification
- [x] Generate a cryptographically random 160-bit TOTP secret and provision an RFC-compatible otpauth URI.
- [x] Encrypt the secret at rest with AES-256-GCM and an explicit key-version identifier.
- [x] Permit enrolment only for PENDING accounts with MFA enforced; do not overwrite an already verified credential.
- [x] Verify the first TOTP challenge and atomically mark the credential verified/enabled with its accepted moving counter.
- [x] Audit enrolment start and successful verification without logging or persisting plaintext secrets/codes.
- [x] Keep the staff account PENDING; no session issuance or account activation.
- [x] Add PostgreSQL integration tests for encrypted storage, invalid challenge, concurrent confirmation (one winner) and re-enrolment rejection.
- [x] Full CI PASS: PostgreSQL service, schema validation, Prisma generation, disposable DB push, TypeScript, lint, tests and production build (run 46156318919).
- [ ] Secret-manager provisioning, backup-code lifecycle, login route integration, browser delivery of provisioning URI and key rotation/recovery remain separate gates.


## Phase 13 — password + TOTP login service
- [x] Verify the scrypt password hash and enrolled TOTP challenge in one server-only authentication service.
- [x] Enforce account and client-IP lockout buckets before password verification; count invalid password, account state, MFA and replay attempts.
- [x] Return one generic authentication failure shape for invalid credentials, pending/suspended users and invalid MFA.
- [x] Consume the TOTP moving counter atomically before issuing a session; reject replay.
- [x] Issue opaque random session tokens while persisting only SHA-256 digests.
- [x] Clear account/IP rate-limit buckets only after successful session issuance.
- [x] Revalidate current MFA credential state during session issuance and resolution.
- [x] Add PostgreSQL integration tests for successful two-factor login, session resolution, TOTP replay, generic password failure and pending-account denial.
- [x] Full CI PASS: PostgreSQL service, schema validation, Prisma generation, disposable DB push, TypeScript, lint, tests and production build (run 46156670138).
- [ ] HTTP login/logout routes, CSRF/origin validation, trusted proxy/IP handling, Secure/HttpOnly/SameSite cookie delivery, session revocation UX, and key rotation remain gated follow-up work.


## Phase 14 — integrated Twiga-style supply + Jumia-style marketplace architecture
- [x] Define one integrated JATA FOODS platform: customer marketplace and supply/procurement network share one canonical order lifecycle.
- [x] Specify marketplace discovery, categories, search, product cards, seller offers, buyer basket, checkout, tracking, reorders and verified reviews.
- [x] Specify supplier onboarding/verification, approved offers, RFQs, landed-cost sourcing, purchase-order approval and inventory traceability.
- [x] Define actor boundaries, tenant isolation, staff roles, customer consent and human approval gates.
- [x] Define implementation sequence from secure HTTP auth through marketplace, supplier, procurement, inventory, delivery, WhatsApp and payment sandbox.
- [ ] Implement and test authenticated marketplace read APIs and buyer-scoped basket/checkout.
- [ ] Complete HTTP auth boundary and independent security review before exposing internal operations routes.
- [ ] No production activation, persistent migration, supplier commitment, live payment, WhatsApp send, payout or deployment without explicit owner approval.


## Phase 15 — marketplace catalogue read service
- [x] Query only ACTIVE products with a currently valid standard or buyer-specific published price.
- [x] Require at least one eligible source: available JATA stock or an available offer from an APPROVED supplier.
- [x] Apply search, category, bounded pagination and buyer-specific price precedence.
- [x] Return a customer-safe card shape without supplier acquisition cost, private contacts or document fields.
- [x] Add unit tests for buyer pricing, standard pricing, source eligibility projection, input bounds and pagination.
- [ ] Run full CI and resolve any type, lint, test or production-build failures.
- [ ] Add authenticated buyer identity and route-level tenant isolation before exposing this service through HTTP.
- [ ] Basket, checkout, order creation and payment remain separate subsequent phases.


## Phase 16 — buyer quote acceptance and order conversion
- [x] Convert only a buyer-owned, SENT and unexpired quote after the caller has authenticated the buyer and obtained explicit acceptance.
- [x] Require an active buyer-owned delivery site.
- [x] Recheck product active state and current fulfilment eligibility at conversion.
- [x] Classify each line for operations as JATA stock or approved supplier-direct sourcing.
- [x] Create a PENDING_APPROVAL order and immutable price/quantity line snapshots.
- [x] Transition the quote to CONVERTED atomically with order, audit and idempotency response.
- [x] Reject duplicate/raced quote conversion and conflicting idempotency-key reuse.
- [x] Add disposable PostgreSQL integration coverage for conversion and replay.
- [x] Add staff-authorized quote publication: only active OWNER/OPERATIONS/PROCUREMENT staff with enrolled MFA can transition a non-empty unexpired DRAFT quote to SENT; audit the action.
- [ ] Run CI and resolve any type, lint, test or build failures.
- [ ] Add authenticated buyer route, rate limits, CSRF/origin validation and tenant-isolation tests.
- [ ] Stock reservation, supplier purchase orders, payment, dispatch and notifications remain separate approval-gated phases.


## Phase 17 — secure staff HTTP authentication boundary
- [x] Add server-side Prisma singleton for App Router handlers.
- [x] Add exact configured-origin validation for state-changing staff auth requests.
- [x] Add signed reverse-proxy client-IP verification with timestamp freshness and constant-time HMAC comparison; never trust arbitrary forwarding headers.
- [x] Add password + TOTP login endpoint with bounded JSON input, generic authentication failures and server-only secret use.
- [x] Set opaque staff session in Secure (HTTPS), HttpOnly, SameSite=Lax cookie scoped to /api/staff.
- [x] Add logout endpoint that revokes the server-side session before clearing the cookie.
- [x] Add session endpoint that resolves and revalidates staff identity server-side; client role claims are never trusted for authorization.
- [x] Add unit tests for exact origin and signed proxy IP checks.
- [ ] CI and route-level integration tests must pass before treating this phase as accepted.
- [ ] Reverse-proxy signing must be configured and independently tested in the deployment environment before login can operate.
- [ ] No staff account activation, owner bootstrap endpoint, production secrets, persistent migration or deployment in this phase.


## Phase 18 — official Meta WhatsApp Business Platform Cloud API
- [x] Normalize the user-supplied JATA FOODS number 0724317010 to E.164 +254724317010.
- [x] Add server-only Meta Cloud API template transport with runtime-configured Graph API version, Phone Number ID and access token.
- [x] Require both provider selection and explicit live-send flag before any outbound Meta API call.
- [x] Add bounded serializable transaction retries for transient order-conversion conflicts found during CI.
- [x] Require exact active buyer WhatsApp consent before a template send.
- [x] Add Meta GET webhook verification-token challenge.
- [x] Verify POST webhook raw bytes with Meta App Secret and X-Hub-Signature-256 HMAC-SHA256.
- [x] Stream and bound webhook bodies to 3 MB.
- [x] Bind incoming webhook payloads to both the configured Meta Phone Number ID and JATA FOODS display number.
- [x] Persist verified webhook payloads and OutboxEvent atomically with duplicate-payload receipt protection.
- [x] Keep the application default provider mock and live WhatsApp disabled.
- [ ] CI: Prisma validation/generation, PostgreSQL schema sync (`db push`), TypeScript, lint, tests and build.
- [ ] Establish a complete migration baseline before any deployable migration; no partial migration was retained.
- [ ] Route-level webhook tests and downstream inbox/order-event processing.
- [ ] Meta Business/WABA verification, number ownership, phone-number registration and webhook subscription.
- [ ] Opt-out handling, status reconciliation and independent security review.
- [ ] Explicit owner approval before provider activation or any live send.


## Phase 19 — WhatsApp inbox event normalization
- [x] Add a pure normalizer for inbound text, interactive button replies and list replies from verified Meta webhook payloads.
- [x] Normalize sent, delivered, read and failed message delivery-status events.
- [x] Bound inbound text/profile lengths and reject malformed event identifiers/timestamps safely.
- [x] Detect exact opt-out commands without matching ordinary sentences that merely contain words such as “stop”.
- [x] Add unit tests for event normalization, malformed payloads, bounds and opt-out intent.
- [x] Persist normalized inbound messages and append-only delivery-status events in the same transaction as the verified webhook receipt/outbox event.
- [x] Enforce provider-message idempotency and status-event deduplication at PostgreSQL unique constraints.
- [x] Persist opt-out intent as an explicit inbox attribute; do not infer buyer identity or silently grant/revoke consent.
- [x] Add strict buyer-contact resolver: only one active contact attached to an ACTIVE buyer can match; ambiguous/unmatched senders remain unlinked.
- [x] Apply exact opt-out transactionally across all matching WhatsApp consent records for the sender address, including shared/ambiguous buyer-contact cases, before webhook processing commits.
- [x] Add outbound dispatch guard: exact buyer/channel/address consent must be GRANTED and any REVOKED WhatsApp consent record for that destination suppresses delivery.
- [x] Implement SKIP LOCKED outbox claims, expiring lease tokens, stale-worker rejection, bounded exponential retry and dead-letter state.
- [ ] Add event-type dispatch handlers, worker scheduling/monitoring and PostgreSQL concurrency integration tests.
- [ ] Add authenticated buyer ordering conversation and explicit quote-acceptance interaction.
- [ ] Add human handoff and idempotent message delivery-status reconciliation.
- [ ] Full CI and independent security review before any customer-facing activation.
- [ ] No live WhatsApp send, Meta number migration, production migration or deployment.


## Phase 20 — gated WhatsApp outbox worker runtime
- [x] Add a disabled-by-default authenticated worker endpoint with bounded batch size.
- [x] Claim outbox events using PostgreSQL SKIP LOCKED leases; complete/reschedule only with the matching unexpired lease.
- [x] Add bounded retry/dead-letter handling and reject unsupported event types.
- [x] Acknowledge only webhook events whose durable receipt is present; inbox/status/opt-out persistence remains atomic in the verified webhook transaction.
- [x] Add unit coverage for the registered event handler.
- [ ] Disposable-PostgreSQL concurrency tests proving two workers cannot claim the same active event.
- [ ] Monitoring, schedule configuration, dead-letter alerting and safe replay controls.
- [ ] Buyer conversation processor, explicit quote acceptance over authenticated WhatsApp identity, human handoff and delivery-status reconciliation.
- [ ] Keep worker disabled and live WhatsApp sending disabled until provider verification, independent review and explicit owner approval.


## Phase 21 — WhatsApp buyer conversations and explicit order acceptance
- [x] Persist buyer conversation state, basket and human-handoff state; record inbound processing state.
- [x] Resolve only one active BuyerContact for an ACTIVE buyer; unmatched/shared phone numbers fail closed to staff handoff.
- [x] Require buyer-specific GRANTED WhatsApp consent and block if any matching sender-address consent is REVOKED.
- [x] Add deterministic catalogue search, basket add/review, delivery-site listing and draft quote commands.
- [x] Reuse persisted quote and order conversion services; explicit ACCEPT requires a registered approver, SENT unexpired quote and buyer-owned active delivery site.
- [x] Quote publication resumes the quote-specific conversation; staff handoff resolution requires active staff, enforced and verified MFA, an allowed role and an audit event.
- [x] Wire verified inbound webhook events through the outbox worker to the conversation processor; status callbacks remain append-only.
- [x] Add tests for unmatched/ambiguous identity, consent denial, opt-out, handoff pause, duplicate processing and MFA-gated handoff resolution.
- [ ] Add per-sender transactional serialization and end-to-end PostgreSQL tests for concurrent messages, basket idempotency, quote publication and explicit acceptance.
- [ ] Add staff UI/API routes, controlled outbound template delivery, delivery-status reconciliation, scheduler/monitoring and dead-letter alerting.
- [ ] Keep worker/provider sends disabled pending independent security review and explicit owner approval.
