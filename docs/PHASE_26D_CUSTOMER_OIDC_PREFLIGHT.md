# Phase 26D.1 — customer OIDC runtime boundary

**Status:** implementation added; exact-head CI and local cryptographic integration are being verified.
**Parent:** Phase 26D preflight PR #37.
**Release state:** OPEN / DRAFT. Provider remains disabled unless explicitly configured. No Cognito user pool, app client, client secret, provider account, callback registration, Railway variable, production migration or deployment has been configured.

## Implemented

- Exact pinned runtime dependency: `openid-client@6.9.1`; package manifest and npm lockfile are updated together.
- Server-side OIDC discovery from the configured issuer identifier only; the exact issuer must also be present in the existing `CUSTOMER_IDENTITY_TRUSTED_ISSUERS` allow-list.
- Public-client authentication method `none`, authorization-code flow, PKCE S256 and RS256-only ID-token signing.
- Discovery issuer, authorization endpoint, token endpoint and JWKS URI must exactly match the deployment's explicit configuration.
- Provider metadata must advertise authorization-code response and PKCE S256.
- Authorization requests include exact callback, `openid` scope, random state, random nonce, PKCE S256 and `max_age=600`.
- Five-minute one-time login transaction. State and browser-binding values are SHA-256 digests only; nonce and PKCE verifier are AES-256-GCM encrypted at rest with a dedicated 32-byte server-only key.
- OIDC start is limited to five attempts per signed client IP per 15-minute window using a dedicated HMAC pepper; rate-limit storage contains only a keyed digest.
- Callback atomically consumes the transaction before provider error handling or code exchange. Wrong-browser, expired, replayed and malformed state is rejected.
- The OIDC client performs authorization-code exchange and ID-token validation with explicit RS256 ID-token signing and non-repudiation signature checks enabled. The wrapper requires exact issuer, non-empty subject, valid issued-at and a recent authentication time; if a Cognito `token_use` claim is present it must equal `id`.
- Only an existing immutable `(issuer, subject)` mapping for an ACTIVE CUSTOMER principal can receive a JATA session. No email/phone/profile claim is used for identity matching or linking.
- Session records persist only the existing opaque-token SHA-256 digest. The raw token is delivered once in the existing HttpOnly/Secure/SameSite=Lax customer session cookie. OIDC sessions use a distinct `OIDC_VERIFIED` assurance value.
- A review-only SQL file accompanies the additive Prisma model and enum change.

## Required environment configuration — NOT SET

- `CUSTOMER_OIDC_ENABLED=true`
- `CUSTOMER_OIDC_ISSUER` — must exactly match one entry in `CUSTOMER_IDENTITY_TRUSTED_ISSUERS`
- `CUSTOMER_IDENTITY_TRUSTED_ISSUERS` — existing server-side comma-separated trusted issuer allow-list
- `CUSTOMER_OIDC_CLIENT_ID` — public client; no client secret is used by this implementation
- `CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT`
- `CUSTOMER_OIDC_TOKEN_ENDPOINT`
- `CUSTOMER_OIDC_JWKS_URI`
- `CUSTOMER_OIDC_REDIRECT_URI` — exact `https://<PUBLIC_BASE_URL-host>/api/customer/oidc/callback`
- `PUBLIC_BASE_URL`
- `CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY` — 32 random bytes encoded as unpadded base64url (43 characters)
- `CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER` — dedicated random secret of at least 32 bytes, distinct from all other authentication/proxy secrets
- `TRUSTED_PROXY_IP_HMAC_SECRET` — existing signed-proxy assertion key required to obtain the client IP; raw forwarding headers are never trusted

Do not configure these values until the provider, app client, exact issuer, callback URL, Kenya sign-in requirements, and key-management/rotation procedure are approved. Do not commit secrets.

## Security and functional boundaries

- No new principal or identity mapping is created by OIDC login.
- No email, phone, preferred username, display name or user-info value is used to match or provision an account.
- No customer buyer membership, catalogue, cart, checkout, order, payment, dispatch or supplier authority is granted by authentication.
- Login transaction secrets are encrypted at rest; the encryption key is not stored in the database. Rotating that key invalidates pending five-minute login transactions; there is no automatic multi-key rotation path.
- The OIDC transaction is one-shot and browser-bound. Failed provider responses also consume the transaction.
- Existing session resolution continues to check principal state, session expiry, revocation and rotation.
- The provider remains default-off; absent configuration causes fail-closed responses.
- The code does not provision AWS Cognito resources or activate external delivery channels.

## Verification still required

1. Exact-head GitHub Actions CI: Prisma validate/generate, disposable database push, typecheck, lint, full tests, build and marketplace/browser smoke tests.
2. Exact-head CI includes a local loopback OIDC provider with a generated RSA signing key. It exercises valid RS256 verification and rejection of forged signatures, unknown `kid`, wrong issuer, wrong audience, wrong nonce, expired ID tokens, stale `auth_time`, mismatched state, wrong PKCE verifier and authorization-code replay.
3. Confirm provider-specific discovery metadata and public-client token endpoint behavior using an approved non-production Cognito pool; this remains NOT TESTED because no pool/client has been approved or configured.
4. Apply the additive SQL only to a disposable staging database after review. Production migration requires separate explicit owner approval.

CI tests that mock `openid-client` prove the application passes the required validation parameters; they do not replace the real cryptographic integration test or prove a live provider is configured.
