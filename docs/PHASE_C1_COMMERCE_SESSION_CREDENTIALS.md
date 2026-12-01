# Phase C1 — commerce session credential primitives

Status: **implemented source and unit tests; not an authentication system**.

## Included
- Generate 256-bit cryptographically random URL-safe opaque session tokens.
- Validate the exact encoded token shape before hashing.
- Derive a stable SHA-256 digest for database lookup; raw bearer tokens must not be persisted.
- Unit tests cover token shape, uniqueness, digest format/stability and malformed input rejection.

## Deliberately not included
- No identity provider, assertion verifier, issuer allow-list or account-linking flow.
- No principal creation, session database writes, cookie, route, login/logout, refresh, rotation or recovery.
- No buyer membership approval, tenant authorization or customer cart activation.
- No runtime flag or provider fallback.

The existing `CommerceSession` schema is a storage shape only. These primitives do not make it authoritative. A future session service must validate a provider assertion server-side, resolve the immutable issuer/subject mapping, lock and verify principal state, then create the digest-only session atomically. It must also enforce expiry/revocation and secure cookie/origin controls. That service remains blocked pending the identity-provider and proofing policy decision plus independent review.

No database migration, persistent DB change, deployment, provider activation, WhatsApp send or customer operation is authorized by this increment.
