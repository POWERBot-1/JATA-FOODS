# Phase C2 — database-backed commerce session lifecycle

Status: **source and unit tests committed; CI verification pending**.

## Implemented
- Issue a session only for an already-existing immutable issuer/subject mapping.
- Require an ACTIVE CUSTOMER principal; supplier and delivery principals cannot use customer sessions.
- Reject identity assertions older than the stored mapping verification timestamp or later than the supplied server time.
- Persist only the SHA-256 digest of a cryptographically random 256-bit token.
- Eight-hour expiry; resolve checks revocation, expiry, authentication timestamp, principal status and principal kind.
- Revoke a single session idempotently.

## Trust boundary
The issuer/subject input is trusted only when passed by a server-only OIDC callback that has already validated issuer allow-list, signature, audience, nonce, expiry and replay. No such callback or provider is implemented here. These service functions are not exposed through HTTP routes and do not authenticate browser requests by themselves.

The raw token must be returned once to a future route handler, placed only in a Secure, HttpOnly, SameSite cookie with origin/CSRF protections, and never logged or returned to client-side JavaScript. Cookie issuance, logout routes, CSRF/origin checks, session rotation, account recovery, provider selection and provider verification remain separate work.

No identity mapping or principal is created/activated by this code. No buyer membership is granted or inferred. Existing legacy BuyerContact.isApprover is not consulted. No migration, production database write, provider activation, WhatsApp operation, payment or deployment is authorized.
