# Phase 13 — password and TOTP staff login

## Scope
Implement server-side authentication orchestration for staff using the existing scrypt password hashes, encrypted TOTP credentials, replay guard, rate-limit buckets and opaque database sessions.

## Implemented
- Normalize the email identity and validate request inputs.
- Check account and client-IP lockout buckets before expensive password verification.
- Verify the password hash and TOTP using the configured MFA encryption key version.
- Treat unknown, pending, suspended, missing-MFA, invalid-password, invalid-code and replay outcomes as the same `{ authenticated: false }` result.
- Count failed password, MFA and replay attempts against both account and IP buckets.
- Atomically consume the matched TOTP moving counter before session issuance.
- Issue a random opaque session token; persist only its SHA-256 digest.
- Clear the account and IP buckets only after session issuance succeeds.
- Re-check the current MFA credential's verified/enabled state when issuing and resolving sessions.

## Explicit exclusions
- No HTTP route, browser cookie, client-side auth state or public endpoint.
- No CSRF/origin middleware or trusted-proxy IP extraction in this phase.
- No password reset, recovery/backup codes, session management UI or owner activation.
- No production secrets, persistent migration, live WhatsApp/payment, supplier activation or deployment.

## Required route protections before exposure
- Same-origin/CSRF validation for browser mutations.
- Secure, HttpOnly, SameSite cookie with bounded path and expiry.
- Trusted client-IP extraction only from a configured proxy boundary; never trust arbitrary forwarded headers.
- Generic response status/body and no credential/code logging.
- Strict input-size limits, content-type validation and request throttling.
- Logout must revoke the server-side session and clear the cookie.
- Session resolution must run server-side and authorization must be role-gated per operation.

## Required runtime secrets
- `AUTH_RATE_LIMIT_PEPPER`: unique random secret of at least 32 bytes.
- `MFA_ENCRYPTION_KEY_HEX`: 32-byte key represented as 64 hex characters.
- `MFA_ENCRYPTION_KEY_VERSION`: active key version identifier.
- Provision only through a secret manager; no real values in source control.

## Acceptance
Require Prisma validation/generation, TypeScript, lint, all unit tests, disposable PostgreSQL integration tests and production build to pass. Do not expose the service through a route until route-level security tests pass.
