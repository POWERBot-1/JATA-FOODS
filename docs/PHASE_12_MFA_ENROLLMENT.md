# Phase 12 — staff TOTP MFA enrolment and verification

## Scope
Provide the cryptographic and persistence service for first-time staff TOTP enrolment. This is not a public HTTP endpoint and does not activate staff accounts.

## Implemented
- Generate a 160-bit random TOTP secret using the existing cryptographic primitive.
- Return a provisioning URI only to a trusted server-side caller; callers must deliver it through a protected enrolment experience and must never log it.
- Encrypt the secret at rest using AES-256-GCM and a configured key-version identifier.
- Restrict enrolment to staff accounts in PENDING state with MFA enforced.
- Refuse replacement of an already verified/enabled MFA credential.
- Verify a six-digit RFC 6238 TOTP within the existing ±1 step tolerance.
- Use a conditional database update to ensure concurrent first-time confirmations have one winner.
- Persist the accepted TOTP counter and audit successful verification.
- Keep the account PENDING; do not issue a session or activate staff.

## Required runtime secrets
- `MFA_ENCRYPTION_KEY_HEX`: unique 32-byte key represented as 64 hex characters.
- `MFA_ENCRYPTION_KEY_VERSION`: non-secret key version identifier.
- Both must be provisioned through a secret manager. No real value is committed.

## Explicit exclusions
- No public enrolment endpoint, QR page or client-side secret exposure.
- No login/logout routes, session cookies, password reset, backup/recovery codes or account activation.
- No production migration or production secret configuration.
- No live WhatsApp, payments, supplier activation or deployment.

## Acceptance
Require Prisma validation/generation, TypeScript, lint, all tests including disposable PostgreSQL concurrency tests, and production build to pass. Review secret delivery and key rotation/recovery before runtime integration.
