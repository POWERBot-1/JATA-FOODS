# Phase 25 — first-party passwordless customer identity and WhatsApp linking

**Status: draft implementation and synthetic validation only; NOT LIVE or approved for deployment.**
**Branch:** `arena/15631e31-jata-foods` · **PR:** #30 OPEN / DRAFT

## Direction and authority boundary

JATA FOODS owns its passwordless email authentication; a transactional email provider delivers codes but is not an identity authority. Mailbox possession does **not** grant buyer membership, purchasing authority or access to a buyer tenant. Verification issues a session only to an existing, verified, `ACTIVE` customer identity mapping; it does not create or activate a principal, buyer, membership or capability. There is not yet an approved production provisioning or recovery procedure for those mappings.

An authenticated customer can request a short-lived WhatsApp-link challenge. Only a verified, signature-checked Meta inbound callback on the exact approved WABA, phone-number ID and business number may complete it, and its sender must match the selected E.164 number. The link proves channel possession, not buyer authority or consent. Buyer membership approval remains independent.

## Default-off controls

- `CUSTOMER_EMAIL_AUTH_ENABLED` defaults to off unless exactly `true`.
- `CUSTOMER_WHATSAPP_LINKING_ENABLED` defaults to off unless exactly `true`. When off, the webhook still redacts recognizable link tokens but does not complete links. With the required schema present, unlink remains available to an otherwise authorized session.
- These switches do not enable a provider, worker, outbound messaging, payments, buyer membership or commerce actions. Disabling them does not revoke already issued sessions or existing links; revocation is separate. **Do not set them in a deployed environment as part of this increment.**
- Missing or short customer HMAC secrets, reuse among the three customer secrets, and reuse of common configured proxy, staff, Meta or email-provider secrets fail closed. This check cannot detect reuse with every possible credential; the owner must provision independent random secrets. Production customer HTTP requests require an exact trusted HTTPS origin; request and verification additionally require a current, signed proxy IP assertion. Unsigned forwarded headers are never trusted.

## Draft HTTP contract

- `POST /api/customer/auth/request` — bounded JSON `{ "email": "..." }`; generic response, normalized email, a one-minute resend cooldown and separate email/IP rate buckets. Outside the cooldown, delivery is attempted through the configured email adapter for both known and unknown addresses so the response does not disclose account membership. A cooldown returns the same generic success without sending. A successful request is not proof of delivery or eligibility.
- `POST /api/customer/auth/verify` — bounded JSON `{ "email": "...", "code": "000000" }`; separate verification email/IP limits, constant-time fixed-length digest comparison, five wrong attempts, and one-time consumption of the newest unambiguous, unexpired challenge. An older challenge cannot become valid again when a newer one is spent. The identity mapping must already have been verified when the challenge was issued; it and the active principal are re-read under locks. A successful response sets an opaque, digest-backed, HttpOnly, Secure-on-HTTPS, SameSite=Lax cookie scoped to `/` and returns no bearer in JSON.
- `POST /api/customer/auth/logout` — revokes the presented session and expires the cookie. An outstanding WhatsApp challenge is bound to its issuing session and cannot complete after that session is revoked, rotated or expired.
- `POST /api/customer/whatsapp/link` — authenticated, bounded JSON `{ "phoneE164": "+..." }`; issues a 24-byte random, single-use `LINK` challenge for no longer than ten minutes or the remaining session lifetime. Requests are rate-bounded per principal. Issuance does not disclose whether the phone is already associated with someone else.
- `POST /api/customer/whatsapp/unlink` — locks and revalidates the session/principal, revokes that principal's active WhatsApp links and invalidates its outstanding challenges in the same transaction. A later, explicitly requested challenge may reverify the same principal's phone; another principal cannot silently take it over, even after revocation.
- All customer responses use `Cache-Control: no-store`. Link challenges are consumed only after signed, scoped inbound proof and revalidation of the issuing session and principal. A conflicting provider message ID must not mutate another sender's row or bypass the worker's identity/content check. A link never grants messaging consent or creates a buyer membership.

The scoped receipt and inbound row use matching SHA-256 markers instead of recognizable link tokens; the signed raw body is not persisted. Token-like standalone message bodies are conservatively redacted. An altered structural identifier or ambiguous redaction creates a review blocker, and independent-fragment attestation is required before clearing it. This is not a guarantee that every possible way a user might paste a credential inside arbitrary free text is detected. Receipts and deterministic content digests still require restricted access and an approved retention policy.

WhatsApp catalogue/cart commands remain disabled until identity and independently approved buyer membership pass their own acceptance gates. Any future quote or order must derive buyer and prices server-side; orders remain `PENDING_APPROVAL`, with no automatic payment, stock reservation, supplier purchase, dispatch or refund.

## Persistence and configuration

- `CommerceEmailLoginChallenge` stores a keyed email digest, code digest, attempt count, expiry, consumption time and optional keyed IP digest. Raw codes and email addresses are not stored in the challenge.
- `CommerceWhatsAppLinkChallenge` stores a principal, issuing session, phone, random-token digest, attempt count, expiry and consumption time. The application checks that the session and challenge identify the same principal; the two foreign keys alone do not enforce this composite invariant against arbitrary database writers.
- `CommerceWhatsAppIdentity` stores a unique phone-to-principal association, verification and revocation timestamps. These records are sensitive even after revocation.
- `prisma/review-only/customer-identity-linking.sql` is an additive review artifact for a fresh baseline, **not a deployment instruction** or a migration for an existing version of these tables. A disposable-database catalog comparison against a locally generated Prisma schema diff does not establish production schema equivalence.
- The owner must supply, separately in a hosting secret manager: a verified transactional-email sender and provider credential; `EMAIL_CHALLENGE_HMAC_PEPPER`, `CUSTOMER_AUTH_IP_HMAC_PEPPER` and `CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER` as distinct random secrets of at least 32 UTF-8 bytes; `TRUSTED_PROXY_IP_HMAC_SECRET`; and an HTTPS `PUBLIC_BASE_URL`. No credentials belong in Git or chat.
- The current keyed email digest also identifies the stored email mapping. Rotating or losing its pepper can make existing mappings unreachable. A separately reviewed rekey, provisioning, account recovery and secret-rotation process is required before real customers rely on it.

## Validation and remaining release gates

Synthetic unit and disposable PostgreSQL tests exercise wrong attempts, replay, resends, IP/email limits, identity removal, real lock waits and expiry, signature/scope rejection, credential redaction, provider-ID collisions, session revocation, unlink races, wrong sender, phone ownership, membership separation and default-off behavior. Email transport is stubbed and webhook payloads are synthetic; none of these tests establishes Meta ownership, email deliverability or real customer access. Expiry is checked near the end of a transaction, but that check alone does not prove the database committed before expiry.

Local evidence on the working tree based on `9fdc404`:

- Full synthetic regression: **792 passed, 9 skipped**; the skips are the separately installed audit/commerce database-guard suites. The total includes **35 customer identity PostgreSQL tests**. The organic serialization suite also passed five fresh-process repetitions of its real `40001` barrier.
- The review SQL and a WASM-generated Prisma schema diff produced identical disposable catalog definitions for the three identity tables: 23 columns, 11 indexes and 6 constraints. This is not approval to migrate a persistent database.
- Typecheck and lint passed (one existing lint configuration warning), dependency audit found zero vulnerabilities, and a selective build succeeded without `DATABASE_URL`. That local build used `PRISMA_SCHEMA_ENGINE_BINARY=/usr/bin/true`, which is **not native schema validation**. Unrelated untracked route collisions were excluded from the snapshot.
- These local results are not the final pushed commit's CI status. Check exact-head CI independently before drawing conclusions.

Before any separately authorized production change:

1. Complete independent security/privacy review, abuse and enumeration analysis, incident response, retention and monitoring. A failed or timed-out email-provider request can be ambiguous; if the compensating database update also fails, an issued challenge may remain usable until expiry. Reconciliation and operational handling are not implemented.
2. Verify the controlled proxy strips untrusted assertion headers, signs the actual client IP, and cannot be bypassed. Confirm HTTPS, cookie behavior and provider sender ownership in an approved environment.
3. Review a production migration against the actual database, obtain backups and a tested recovery plan, verify least-privilege database roles, and obtain explicit owner approval. The session/principal composite invariant and historical records require special review.
4. Establish customer provisioning, identity rekey, session revocation and account recovery; removing an email mapping does not automatically revoke sessions already issued for that principal. Complete tenant isolation and buyer-authorization acceptance independently. No phone or email possession alone authorizes a quote, order, payment or stock action.
5. Resolve the existing WhatsApp and payment-provider provisioning gates. No deployment, live email, Meta registration change, live WhatsApp sending, payment, production SQL or PR merge is authorized by this draft.
