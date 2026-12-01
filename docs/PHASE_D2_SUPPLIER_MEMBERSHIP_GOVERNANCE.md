# Phase D2 — supplier organisation membership governance

## Model
- A supplier organisation may have multiple independently authenticated supplier principals.
- `SupplierMembership` binds one active SUPPLIER principal to one approved Supplier organisation.
- Each membership stores a role label and an explicit capability array. Role names do not imply permissions.
- Supplier application approval and supplier principal identity activation are independent prerequisites.

## Grant and revocation
- Membership grant requires an active OWNER staff account, a live staff session, recent enrolled MFA, an approved supplier, an ACTIVE SUPPLIER principal and an explicit approval reference.
- Capabilities are explicitly supplied and allow-listed. No automatic ADMIN grants are made.
- Re-granting a PENDING membership is possible; closed/suspended memberships are not silently reactivated.
- Revocation requires OWNER authority and MFA; it suspends the membership and increments its version.
- Both transitions are transactional and audited.

## Enforcement contract
- `loadSupplierMembershipContext` resolves membership only from database relations and requires supplier APPROVED, principal SUPPLIER/ACTIVE, membership ACTIVE and unexpired.
- `hasSupplierCapability` checks the explicit capability array only.
- Supplier identity cannot use buyer membership, staff roles or a buyer session as supplier authority.

## Not activated
No supplier-facing login, identity provider, invite transport, API route, catalogue mutation, inventory write, order acknowledgement or production migration is connected. Existing staff-only offer management remains the only supplier-offer write path until supplier authentication and channel protections are separately reviewed.
