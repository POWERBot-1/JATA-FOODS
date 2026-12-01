# Phase 26D — customer OIDC preflight boundary

**Status:** configuration validation and PKCE request construction implemented; provider login/callback intentionally not implemented yet.
**Parent:** Phase 26C PR #36.
**Release state:** OPEN / DRAFT. No provider account, user pool, client, secret, endpoint, callback registration, customer session, identity mapping, production migration, Railway variable or deployment has been configured.

## Implemented

- Server-only, default-off OIDC configuration loader.
- Requires an explicit issuer, public client ID, authorization endpoint, token endpoint, JWKS URI, exact callback URI and application base URL.
- Requires canonical HTTPS URLs; rejects credentials, fragments, query strings, non-default ports and malformed issuer paths.
- Pins callback path to `/api/customer/oidc/callback` on the configured `PUBLIC_BASE_URL` origin. It does not accept a caller-controlled redirect.
- Requires exact issuer and endpoint equality against OIDC discovery metadata.
- Builds authorization-code requests only, with `openid` scope, PKCE `S256`, state, nonce and `max_age=600`.
- Rejects malformed state, nonce and code-challenge values.
- Adds unit tests for disabled-by-default behavior, malformed configuration, callback substitution, insecure URLs, discovery endpoint substitution and PKCE parameters.

## Deliberately not implemented

This branch does not expose a login or callback route and cannot issue a session. The current package manifest and lockfile do not contain a dedicated OIDC relying-party/JWT validation library. A hand-written JWT/JWKS verifier would create unnecessary signature, algorithm-confusion, key-rotation, issuer, audience, nonce and token-type risk.

Before implementing callback/session issuance, pin a maintained OIDC relying-party library (preferred: `openid-client` for provider-neutral discovery, authorization-code/PKCE and ID-token validation; use a supported Cognito verifier when the implementation is intentionally Cognito-specific), update `package.json` and `package-lock.json` together, and prove exact-head CI. Do not add a loose semver dependency or bypass lockfile reproducibility.

## Callback acceptance requirements

1. One-time state persisted server-side with short expiry and atomic consume semantics; nonce bound to the same transaction.
2. PKCE verifier never returned to the browser or logged.
3. Authorization code exchanged only at the configured token endpoint and with the exact redirect URI.
4. ID token signature, algorithm, `kid`, issuer, audience, `azp`, expiry, issued-at, authentication time, nonce and token type validated by the vetted library.
5. JWKS rotation and unknown-`kid` refresh behavior handled by the library; no stale-key fallback on failed refresh.
6. Resolve only one pre-existing `(issuer, subject)` mapping for an ACTIVE CUSTOMER principal. Do not auto-create or link identities from email/phone claims.
7. Issue a random opaque JATA session with digest-only persistence and Secure/HttpOnly/SameSite cookie. Never return provider tokens to the browser.
8. Session revocation, account suspension and active principal state rechecked on every protected request.
9. No buyer membership or purchasing capability is implied by successful authentication.

## Configuration contract

- `CUSTOMER_OIDC_ENABLED` — must remain unset/false until provider and callback acceptance.
- `CUSTOMER_OIDC_ISSUER`
- `CUSTOMER_OIDC_CLIENT_ID`
- `CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT`
- `CUSTOMER_OIDC_TOKEN_ENDPOINT`
- `CUSTOMER_OIDC_JWKS_URI`
- `CUSTOMER_OIDC_REDIRECT_URI` — exact `https://<PUBLIC_BASE_URL-host>/api/customer/oidc/callback`
- `PUBLIC_BASE_URL`

No values are added to Railway or any deployment environment in this PR.

## Verification

CI must run Prisma validation/generation, TypeScript, lint, all tests and production build on the exact PR head. The config tests are not proof of OIDC token verification or a live provider integration.
