# Phase C4 — buyer membership approval, invitation and revocation

> **Historical phase snapshot:** superseded by [Phase E commerce integrity](PHASE_E_COMMERCE_INTEGRITY.md). Descriptions below reflect the earlier phase, not current service signatures or controls. Production activation remains blocked.

Status: service primitives only; production activation is blocked. The invitation claim now has unit and gated PostgreSQL concurrency tests; check the exact-head GitHub Actions results for CI status.

## Implemented
- Tenant-scoped invitation creation guarded by explicit BUYER_MEMBER_MANAGE capability.
- 256-bit random invitation token; only SHA-256 digest is persisted; 72-hour default expiry.
- Invitation acceptance checks an ACTIVE CUSTOMER principal and ACTIVE tenant, invitation state/expiry and duplicate memberships. A conditional `PENDING` claim precedes membership creation in the same transaction. Gated PostgreSQL tests force two principals to read one pending invitation, revoke it after its initial read, and force a competing membership insert; the tests require a single winner, no revocation resurrection and rollback of a failed claim.
- Explicit approval of pending membership requires a different active actor with BUYER_MEMBER_MANAGE and a non-empty approval reference.
- Suspend/revoke changes apply only to a different active member in the actor's tenant and increment membership version.
- Authorization context loader reads principal, tenant, membership and capabilities from Prisma relations; it accepts no caller-supplied role/capability claims.

## Limits and controls
- This is a service layer only. No route, cookie, provider callback, invitation delivery, email/SMS/WhatsApp transport or UI is connected. Do not expose or activate these methods yet.
- **Known authorization blocker:** creation and management accept a caller-supplied `BuyerAuthorizationContext` snapshot without transactionally binding it to a verified session or rechecking the manager's current membership. In a disposable PostgreSQL experiment, a context loaded before revocation still issued an invitation after revocation. Other membership changes use the same snapshot pattern and their target updates are not conditional. Caller-supplied principal IDs on acceptance are likewise not authentication. These methods need a reviewed server-side session binding, current authority checks serialized with revocation, conditional state transitions, audit and real concurrency tests before exposure.
- Invitation email is descriptive metadata, not proof of identity or a recipient restriction. Until a verified-session route exists, the accepted principal ID is not evidence of identity; a stolen token could be presented for another active principal. Token delivery, recipient policy, rate limits and abuse recovery remain unimplemented.
- Invitation acceptance creates an ACTIVE membership on the basis of the invitation grant, but that grant must not be treated as trustworthy until issuer authority and recipient identity are independently enforced.
- First business account approval, evidence verification, buyer owner/bootstrap authority and dual-control recovery remain a separate JATA staff governance workflow.
- Self-approval and self-revocation are rejected in the current service checks. Supplier and delivery principal kinds are rejected at the initial acceptance read. The tests above do not prove serialization against concurrent principal or tenant suspension, session revocation or every membership-management transition.
- No production migration or DB operation is performed; no identity provider, messaging, payments, deployment or customer operations are activated.
