# Phase 26B — customer identity provider boundary and selection

**Status:** architecture and procurement gate; implementation remains disabled.
**Parent:** Phase 26A PR #34.
**Production activation:** NOT AUTHORIZED. No provider account, user pool, SMS sender, secret, callback URL, customer principal, session, membership, migration or production deployment is provisioned by this phase.

## Decision

JATA FOODS will integrate customer authentication through a standards-based, server-side OpenID Connect (OIDC) relying-party boundary. The application owns its immutable internal principal, external identity mapping, session lifecycle and all buyer authorization. The identity provider proves control of an authentication credential; it does not grant buyer membership, organization ownership, purchase approval, supplier access, staff access or delivery access.

**Preferred managed-provider candidate: Amazon Cognito User Pools (Essentials tier), subject to owner procurement approval and a live Kenya delivery acceptance test.** This is a candidate recommendation, not an approved purchase or configured production dependency.

Why this candidate:
- Cognito supports hosted managed login and issues OIDC-compatible JWTs for a relying-party application to validate.
- Cognito Essentials includes passwordless sign-in options, including one-time codes and passkeys; Lite does not include those passwordless sign-in options.
- AWS End User Messaging documents SMS delivery support for Kenya (+254), but Kenya requires sender registration. Support in a country table is not proof that a particular sender, route, Kenyan carrier or user device will receive a timely OTP.
- Cognito is independent of the Railway application runtime; the app can validate issuer-bound tokens and retain its own opaque, revocable JATA session rather than use provider tokens as application sessions.

Official references:
- Cognito authentication and managed login: https://docs.aws.amazon.com/cognito/latest/developerguide/authentication.html
- Cognito pricing and feature tiers: https://aws.amazon.com/cognito/pricing/
- Cognito SMS configuration: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-sms-settings.html
- AWS End User Messaging country coverage (Kenya): https://docs.aws.amazon.com/sms-voice/latest/userguide/phone-numbers-sms-by-country.html
- Kenya SMS sender registration and channel support: https://docs.aws.amazon.com/end-user-messaging/latest/userguide/nx-supported-countries-africa.html

## Cost and operational implications

- Cognito user-pool monthly active user pricing depends on the selected feature tier and account eligibility; Essentials is required for managed passwordless OTP sign-in.
- SMS is separately chargeable through AWS End User Messaging/SNS routing, and Kenya sender registration and any required carrier/route requirements must be completed. Do not assume a free production SMS allowance.
- Actual Kenya OTP unit cost, sender registration charges, account region, throughput, deliverability, tax and support terms must be confirmed in the AWS account's current pricing/console before any paid setup.
- Do not create resources or incur charges as part of this PR.

## Required provider acceptance before integration

1. Owner approves the named provider, feature tier, expected spend ceiling and billing account.
2. Complete Kenya (+254) sender registration and verify OTP delivery on Safaricom and Airtel test numbers; record send, delivery and verification outcomes and actual charges. Test abuse controls and SMS pumping limits.
3. Configure a dedicated development/staging user pool only after approval; no production pool or production credentials in this phase.
4. Register exact HTTPS callback and logout URLs; no wildcard redirect URI. Require authorization code flow with PKCE S256; no implicit flow and no password grant.
5. Validate OIDC discovery issuer exactly, signature via current JWKS, key algorithm allow-list, key ID, audience/client ID, nonce, state, PKCE verifier, expiry, issued-at, authentication time, token-use/type and replay. Reject unsigned, wrong-issuer, wrong-audience, stale, replayed or ambiguous assertions. Do not trust email or phone claims as immutable principal identifiers.
6. Resolve (issuer, subject) to exactly one pre-existing JATA identity mapping; do not auto-create or activate a principal on first login. Account linking and recovery require separate proof and audit.
7. Convert successful provider verification into a new random JATA opaque session; store only its digest, set Secure/HttpOnly/SameSite cookie, rotate/revoke sessions and re-check active principal on every protected request. Never use provider access/ID tokens as buyer authorization.
8. Complete independent security review, privacy/retention review, incident/recovery runbook and exact-head CI before any production approval.

## Existing repository boundaries

- CommercePrincipal, CommerceExternalIdentity, CommerceSession, BuyerMembership and the buyer authorization transaction services already provide data-model/service foundations. Their existence is not proof of production-safe tenant isolation or enabled identity provisioning.
- lib/services/buyer-identity.ts deliberately exposes provider-independent contracts and fail-closed lifecycle functions. It does not verify JWTs or issue customer sessions.
- lib/services/customer-email-auth.ts is a separate default-off first-party email challenge implementation. It only authenticates an already-existing verified ACTIVE customer identity mapping; it does not create principals or buyer memberships. It is not the selected primary provider and must not be silently enabled or treated as a production identity authority.
- Existing customer auth routes remain default-off. Do not set CUSTOMER_EMAIL_AUTH_ENABLED or add provider secrets in Railway.
- Buyer membership services and quote-to-order/cart paths must remain inaccessible until trusted session binding, bootstrap approval, membership lifecycle, transaction-bound tenant enforcement and stock entitlement are independently accepted.

## Explicit non-goals

No provider SDK/dependency, OIDC callback, account provisioning, customer login UI, first-business bootstrap, membership approval route, SMS send, provider account, secret, production schema change, live feature flag, payment, WhatsApp, dispatch, deployment or merge is included. This avoids implementing an unverified provider contract or incurring costs before the owner decision.

## Current gate

**BLOCKED — provider procurement and Kenya delivery acceptance require owner approval.** Engineering may continue with provider-independent tests and security review, but may not invent provider credentials, enable email OTP, or activate buyer authority. A successful CI run cannot substitute for provider approval or production security acceptance.
