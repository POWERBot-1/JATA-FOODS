# Phase C4 — buyer membership approval, invitation and revocation

Status: implementation and mocked unit tests committed; GitHub Actions verification pending.

## Implemented
- Tenant-scoped invitation creation guarded by explicit BUYER_MEMBER_MANAGE capability.
- 256-bit random invitation token; only SHA-256 digest is persisted; 72-hour default expiry.
- Invitation acceptance requires an ACTIVE CUSTOMER principal and ACTIVE tenant, checks invitation state/expiry and rejects duplicate memberships; membership creation and invitation consumption share one transaction.
- Explicit approval of pending membership requires a different active actor with BUYER_MEMBER_MANAGE and a non-empty approval reference.
- Suspend/revoke changes apply only to a different active member in the actor's tenant and increment membership version.
- Authorization context loader reads principal, tenant, membership and capabilities from Prisma relations; it accepts no caller-supplied role/capability claims.

## Limits and controls
- This is a service layer only. No route, cookie, provider callback, invitation delivery, email/SMS/WhatsApp transport or UI is connected.
- Invitation email is descriptive metadata, not proof of identity. The authenticated principal is selected only from a verified session by a future server-only route.
- Invitation acceptance creates an ACTIVE membership only because the invitation itself is an explicit grant issued by an already authorized tenant manager; no arbitrary signup grants membership.
- First business account approval, evidence verification, buyer owner/bootstrap authority and dual-control recovery remain a separate JATA staff governance workflow.
- Self-approval and self-revocation are rejected. Supplier and delivery principal kinds cannot receive buyer membership.
- No production migration or DB operation is performed; no identity provider, messaging, payments, deployment or customer operations are activated.
