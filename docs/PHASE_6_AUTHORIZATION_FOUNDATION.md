# Phase 6 — authorization foundation

## Implemented

- Explicit permission allowlists for OWNER, SECURITY, OPERATIONS, PROCUREMENT, FINANCE, SUPPORT and AUDITOR.
- Staff access fails closed unless the server-supplied principal is authenticated, ACTIVE and MFA-verified.
- Generic authorization denial errors avoid disclosing internal permission details.
- Buyer record access is scoped to the buyer's own verified identity for read-only self-service; buyer principals cannot inherit staff write permissions.
- Payout/disbursement is deliberately absent from the permission vocabulary. It requires a separately approved dual-control workflow and cannot be enabled by ordinary RBAC.
- Unit tests cover inactive sessions, missing sessions, MFA enforcement, role separation, buyer scope and disbursement boundary.

## Security boundary

This is a policy layer, not a login system. No authentication provider, session cookie, MFA challenge, identity verification, staff bootstrap, or API route has been connected. The principal must only be created by a trusted server-side authentication adapter after cryptographic session verification. Never accept a principal, role, MFA flag, subject or buyer ID as trusted merely because it appears in browser input or request headers.

Before API exposure, implement and test:
1. A selected authentication provider and server-side session verification.
2. MFA enrolment and challenge verification for every staff session.
3. An owner-only initial bootstrap with no self-service elevation or AI authority.
4. Server-derived buyer identity and tenant-scoped database queries.
5. CSRF/origin protections, request validation, rate limits and audit logging.
6. Authorization integration tests at each route boundary.

## Explicitly not implemented

- No login or account recovery.
- No real MFA provider.
- No staff invitations or role changes.
- No API route exposure.
- No payment, payout, supplier activation or dispatch authority.
- No production database changes or deployment.

A passing policy unit test does not establish authentication or production security.
