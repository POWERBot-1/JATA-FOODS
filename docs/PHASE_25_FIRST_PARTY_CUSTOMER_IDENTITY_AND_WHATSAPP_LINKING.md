# Phase 25 — first-party passwordless customer identity and WhatsApp linking

**Status: persistence contract authored; application implementation and validation pending.**
**Branch:** `arena/15631e31-jata-foods` · **PR:** #30 OPEN / DRAFT

## Approved direction

Implement JATA FOODS-owned passwordless email authentication. Do not add an external identity SaaS or infer identity from a WhatsApp phone number. Email verification proves control of the mailbox only; it does not grant buyer membership, purchasing authority, or access to a buyer tenant.

After email authentication, an authenticated customer may request a short-lived WhatsApp-link challenge. The customer sends that challenge from the intended WhatsApp account to the approved JATA FOODS number. A verified, signed Meta inbound webhook proves possession of that WhatsApp sender number. The challenge must be single-use, expire quickly, be attempt-limited, and be consumed atomically. A successful link associates the phone with the authenticated principal; it does not approve any buyer membership.

## Persistence added in this increment

- `CommerceEmailLoginChallenge`: email-keyed challenge digest, attempt count, expiry, one-time consumption and optional keyed IP digest. Raw email challenge codes must never be stored.
- `CommerceWhatsAppLinkChallenge`: principal-scoped, single-use token digest and target E.164 number.
- `CommerceWhatsAppIdentity`: unique phone-to-principal association, verification timestamp and revocation timestamp.
- Principal relations for WhatsApp identities and pending link challenges.

The companion SQL under `prisma/review-only/` is an additive review artifact, not an executable deployment instruction.

## Required application implementation

1. Normalize email consistently and compute keyed HMAC digests with dedicated, separate peppers. Never log raw codes, bearer tokens, email challenge hashes or full recipient addresses.
2. Request-code endpoint: strict origin/CSRF validation, bounded JSON body, generic response to prevent account enumeration, account/IP throttles, resend cooldown, one active challenge policy and short expiry. Deliver through a configured transactional email provider adapter. Missing provider configuration must fail closed without exposing whether an account exists.
3. Verify-code endpoint: constant-time digest comparison, bounded attempts, atomic one-time consumption, replay protection, and audit events without PII. Resolve only existing, explicitly eligible customer records; do not create a buyer, activate a principal or grant a membership based solely on mailbox control.
4. Session: use the existing opaque commerce-session token service; store only its digest, issue HttpOnly/Secure/SameSite cookies, validate trusted origin and rotate/revoke safely.
5. WhatsApp linking: require an authenticated commerce session to mint a short-lived challenge. The customer sends a command containing that challenge to the configured business number. Match only verified inbound Meta webhook events; atomically consume once; enforce unique phone ownership and provide a revocation path.
6. Buyer membership remains a separate staff-approved authority. A verified email or WhatsApp link must never create an active membership or capabilities.
7. Only after identity and membership acceptance may WhatsApp catalogue/cart commands be enabled. Quotes and orders must derive buyer and prices server-side. Orders remain `PENDING_APPROVAL`; no payment, stock reservation, supplier purchase, dispatch or refund is triggered.

## Configuration contract to implement

- A dedicated email provider credential and verified sender identity, entered by the owner directly in the hosting secret manager.
- Dedicated email-challenge HMAC pepper and client-IP HMAC pepper; never reuse `AUTH_RATE_LIMIT_PEPPER`, session material, Meta secrets or database credentials.
- A stable public application origin for cookie and origin checks.
- No credentials are to be committed or pasted into chat. No provider is assumed configured by this schema increment.

## Validation and release gates

- Add unit and disposable-PostgreSQL integration tests for challenge expiry, resend throttling, wrong-code attempts, replay, concurrent verification, email normalization, enumeration resistance, email delivery failure, session revocation, duplicate WhatsApp link, link replay, wrong sender, revoked link, shared phone and cross-tenant membership isolation.
- Validate Prisma schema and generate the client in CI. Validate the SQL against a disposable database and compare it to Prisma's generated migration diff.
- Do not apply SQL to Railway or any persistent database in this increment.
- Do not deploy, configure live email, activate WhatsApp sending, change Meta registration, merge PR #30 or enable commerce actions as part of this schema increment.

## Explicit boundaries

Email possession is authentication, not organization authority. WhatsApp possession is channel linking, not organization authority. Buyer membership approval, capability assignment, order acceptance, financial approval and fulfilment remain independent authorization decisions.


## Implemented HTTP contract (PR #30 draft)

- `POST /api/customer/auth/request` — JSON `{ "email": "..." }`; generic 202 response; requires exact trusted Origin, signed proxy client-IP assertion and configured email delivery.
- `POST /api/customer/auth/verify` — JSON `{ "email": "...", "code": "000000" }`; consumes the latest valid challenge atomically and sets `jata_customer_session` as an HttpOnly, Secure-on-HTTPS, SameSite=Lax cookie scoped to `/`.
- `POST /api/customer/auth/logout` — revokes only the presented session and expires its cookie.
- `POST /api/customer/whatsapp/link` — authenticated JSON `{ "phoneE164": "+..." }`; returns a ten-minute, single-use `LINK <token>` instruction. Send it from that exact number to the registered JATA FOODS WhatsApp business number.
- `POST /api/customer/whatsapp/unlink` — revokes all active WhatsApp identity links belonging to the current principal.
- Verified inbound linking occurs inside the webhook receipt transaction only after Meta HMAC signature validation and configured WABA/phone-number/business-number scoping. Link-command tokens are stored as a redacted inbound-message projection; already-consumed messages are skipped by the ordinary inbound dispatcher.

### Required runtime configuration (set only in the hosting secret manager)

- `RESEND_API_KEY` — Resend API key for transactional email.
- `CUSTOMER_AUTH_EMAIL_FROM` — verified sender in `Name <address@verified-domain>` format.
- `EMAIL_CHALLENGE_HMAC_PEPPER` — independent random secret, at least 32 UTF-8 bytes.
- `CUSTOMER_AUTH_IP_HMAC_PEPPER` — independent random secret, at least 32 UTF-8 bytes.
- `CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER` — independent random secret, at least 32 UTF-8 bytes.
- Existing `AUTH_RATE_LIMIT_PEPPER` is deliberately not reused for customer challenge or customer IP/rate-limit digests.
- Existing `TRUSTED_PROXY_IP_HMAC_SECRET` must be configured at the controlled proxy and the proxy must sign `x-jata-client-ip`, `x-jata-client-ip-timestamp`, and `x-jata-client-ip-signature` exactly as the existing staff-auth boundary requires.
- Existing `PUBLIC_BASE_URL` must match the browser Origin exactly. Meta webhook secrets and account IDs remain the existing WhatsApp webhook configuration.

No production secret was added, no migration was applied, and no deployment or live customer communication was performed by this implementation.
