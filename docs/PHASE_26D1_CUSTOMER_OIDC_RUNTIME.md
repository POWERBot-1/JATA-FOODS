# Phase 26D.1 — customer OIDC runtime

**Status:** runtime callback and JATA session issuance implemented; provider remains default-off.
**Parent:** Phase 26D preflight PR #37; Phase 26C buyer-organization approval PR #36.
**Release state:** OPEN / DRAFT. No provider account, user pool, client, secret, sender registration, production migration, Railway variable or deployment has been configured.

## Runtime flow

1. The same-origin POST start endpoint checks trusted origin, signed proxy client IP and a dedicated five-attempt/15-minute HMAC rate-limit bucket.
2. It discovers only the configured issuer. Discovery must match the exact configured issuer, authorization endpoint, token endpoint and JWKS URI, and advertise authorization-code plus PKCE S256 support.
3. The relying party is a public client: token endpoint auth is explicitly `none`, response type is `code`, ID-token signing algorithm is pinned to `RS256`, and authentication time is required.
4. A cryptographically random state, nonce, PKCE verifier and browser-binding cookie are created. State and browser binding are stored as SHA-256 digests. Nonce and PKCE verifier are AES-256-GCM encrypted at rest under a dedicated 32-byte key. Login transactions expire after five minutes.
5. The GET callback atomically consumes the state/browser-bound transaction before processing provider errors or exchanging a code. Failed and replayed callbacks cannot reuse the transaction.
6. `openid-client` performs the authorization-code exchange and validates state, nonce, PKCE, ID-token signature, issuer, audience, expiry and max-age. Application checks also require exact issuer, non-empty subject, bounded/fresh `iat` and `auth_time`, and Cognito `token_use=id` when that claim is present.
7. The configured issuer must also appear exactly in `CUSTOMER_IDENTITY_TRUSTED_ISSUERS`. The issuer/subject pair must resolve to an existing verified mapping for an ACTIVE CUSTOMER principal. Email, phone and profile claims are never used to link accounts.
8. A random opaque JATA session is persisted by digest only and returned once in an HttpOnly, SameSite=Lax cookie (Secure in production). The provider tokens are not persisted or returned to the browser.

## Required deployment configuration (all remain unset)

- `CUSTOMER_OIDC_ENABLED=true` — only after separate owner approval.
- `CUSTOMER_OIDC_ISSUER`
- `CUSTOMER_IDENTITY_TRUSTED_ISSUERS` — exact comma-separated issuer allow-list; must contain the configured issuer.
- `CUSTOMER_OIDC_CLIENT_ID` — public client ID, no client secret.
- `CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT`
- `CUSTOMER_OIDC_TOKEN_ENDPOINT`
- `CUSTOMER_OIDC_JWKS_URI`
- `CUSTOMER_OIDC_REDIRECT_URI` — exact HTTPS `/api/customer/oidc/callback` URL on `PUBLIC_BASE_URL`.
- `CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY` — canonical base64url encoding of 32 random bytes.
- `CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER` — dedicated secret of at least 32 bytes, distinct from other application peppers.
- Existing trusted proxy IP configuration required by the application's signed client-IP resolver.

No credentials or sample values are committed. Do not enable provider login before exact issuer/client/callback registration, Kenya delivery/provider acceptance, secret storage, migration review and owner approval.

## Database change

The additive schema introduces a five-minute one-time login transaction table and `OIDC_VERIFIED` session assurance. A review-only SQL file is provided. CI schema changes are applied only to disposable PostgreSQL. The SQL has not been applied to Railway production.

## Verification boundary

A local synthetic OIDC issuer integration exercises valid RS256 signature acceptance and rejection of forged signatures, unknown key IDs, wrong issuer, wrong audience, wrong nonce, expired ID tokens, stale authentication time, state mismatch, PKCE mismatch and authorization-code replay. This is not a live Cognito/production-provider test.

The PR does not create or configure a Cognito pool, prove Kenya SMS delivery, configure a provider callback, create customer principals, auto-link accounts, approve buyer organizations, grant purchasing capabilities, or enable cart/checkout/orders/payments/WhatsApp/dispatch.

## Release gates

- Exact-head CI green.
- Independent security review of route/cookie/proxy behavior, one-time transaction semantics, database migration and session issuance.
- Provider procurement and Kenya OTP acceptance separately approved.
- Dedicated secrets and exact callback/client settings provisioned only in approved staging.
- Live provider acceptance test on approved staging.
- Production migration, provider activation, merge and Railway deployment each require separate owner approval.
