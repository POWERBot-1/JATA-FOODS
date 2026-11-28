# Phase 7 — server-side staff session persistence

## Implemented
- Persisted staff sessions with opaque random 256-bit bearer tokens; only SHA-256 token digests are stored.
- Eight-hour absolute session expiry.
- Session creation is gated on a recent MFA verification timestamp and an ACTIVE staff account with MFA enforced and an enrolled/verified MFA credential.
- Session resolution re-checks staff status, MFA enforcement, expiry and revocation on every lookup.
- Session revocation invalidates the stored token digest.
- Added a staff MFA credential record with encrypted-secret and encryption-key-version fields. These fields are storage scaffolding only; no encryption/decryption or enrolment workflow is implemented.
- Unit tests cover one-way token hashing and the five-minute MFA freshness gate used at session issuance.

## Critical limitations
This is not a complete authentication system. There is no password credential model or password verifier, no TOTP implementation, no MFA enrolment/challenge/backup-code flow, no encryption key management, no login/logout route, no cookie integration and no owner bootstrap. No endpoint may call `issueStaffSession` until a trusted login handler has independently verified the password and MFA challenge.

The session token must be returned only once and set by a server route in a Secure, HttpOnly, SameSite=Strict cookie with an appropriate path. Never put it in localStorage, URLs, logs or client-side JavaScript. Do not use a caller-provided MFA timestamp as proof: it must come from the trusted server-side MFA verifier.

## Database safety
The schema is validated and exercised only through the disposable PostgreSQL CI service. No persistent database migration has been generated or applied. The new schema fields require a reviewed migration before any persistent environment can use this code.

## Not implemented
- Login, logout or recovery endpoints.
- Password storage and verification.
- TOTP/MFA implementation and encrypted-secret key management.
- Initial owner bootstrap or staff invitation/role management.
- Session cookie middleware and route-level authorization integration.
- Production enablement or deployment.
