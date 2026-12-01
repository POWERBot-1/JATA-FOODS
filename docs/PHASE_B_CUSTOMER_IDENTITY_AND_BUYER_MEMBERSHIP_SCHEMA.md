# Phase B — customer identity and buyer membership schema foundation

**Status:** SCHEMA AUTHORING ONLY — NOT VALIDATED, NOT MIGRATED, NOT ACTIVE  
**Branch:** `arena/15631e31-jata-foods`  
**PR:** #30 — preserve OPEN / DRAFT  
**Scope:** customer principal, external identity binding, opaque server-session record, buyer tenant, membership and invitation schema.

## Delivered

The Prisma schema now contains additive models/enums for:

- `CommercePrincipal`: opaque internal principal ID, separate kind/status/version and lifecycle timestamps.
- `CommerceExternalIdentity`: immutable provider `issuer + subject` mapping, unique across principals; phone/email are not keys.
- `CommerceSession`: unique token digest, assurance, authentication/expiry/revocation/rotation timestamps.
- `CommerceTenant`: explicit buyer-organization tenant boundary linked one-to-one to the existing `Buyer`.
- `BuyerMembership`: principal-to-tenant/buyer relation, explicit role and capability list, status/version/approval reference/expiry.
- `BuyerInvitation`: hashed single-use invitation token, scoped tenant/buyer, role/capabilities and expiry/acceptance/revocation state.

The composite membership/invitation relation to `CommerceTenant(id, buyerId)` prevents a tenant ID being paired with a different buyer ID at the relational level. Provider identity uniqueness prevents the same external subject from being bound to multiple principals. Membership uniqueness prevents duplicate active records for the same principal/buyer tenant tuple.

## Deliberate limitations

- This is an additive schema foundation, not a production-ready identity system. No OIDC provider is selected or connected; no token validation, session issuance, cookies, refresh, CSRF/origin checks, recovery, invitation delivery/acceptance or membership approval service exists.
- `CommercePrincipal.kind` reserves CUSTOMER, SUPPLIER and DELIVERY classes, but this phase implements only the customer/buyer membership relationship. Supplier and delivery principals require distinct approved organization membership/grant models and must not inherit buyer capabilities.
- The existing `Buyer` remains a commercial business record. Existing `BuyerContact.phoneE164`, email and `isApprover` remain contact data only and do not grant membership or purchase authority.
- `CommerceTenant` rows are not automatically backfilled for existing buyers. No tenant bootstrap, data migration, migration SQL or persistent database operation is authorized or included.
- The existing `Product`, `SupplierProduct`, `StockLot`, `InventoryLocation` and `ProductPrice` models still do not provide a complete seller-owned offer/stock-custody model. This phase does not imply global inventory is tenant isolated, and it does not authorize stock allocation or orders.
- Prisma enum capability arrays are descriptive storage, not enforcement. Every operation must use server-side capability policy and transactional membership/version/expiry checks. Database constraints and forced RLS/role grants still need a separately reviewed SQL design.
- The session model stores a token digest but does not by itself guarantee high-entropy token generation, one-time delivery, secure cookie settings, rotation/replay detection or safe revocation concurrency. Those require service and security implementation.
- No schema validation, typecheck, tests or CI result is claimed in this document. GitHub Actions must validate the exact commit. Do not apply any migration to a persistent database.

## Next implementation work

1. Review and validate this schema with Prisma and the CI PostgreSQL service.
2. Design the additive SQL migration and rollback/backfill plan as a separate artifact; do not apply it.
3. Implement a provider adapter interface that accepts only cryptographically verified OIDC assertions, with a non-production test stub that cannot issue real sessions.
4. Implement secure session issuance/resolution/revocation with digest-only persistence, strict cookies and request-origin/CSRF protection.
5. Implement buyer membership resolution and approval as separate authorities, with transactionally checked status/version/expiry/capabilities and audit provenance.
6. Implement adversarial tests for issuer/subject uniqueness, token replay/revocation, tenant/buyer composite mismatch, membership expiry/revocation races, cross-buyer access and pool context leakage.
7. Keep all customer cart/quote/order, WhatsApp automation, payments, supplier and delivery activation disabled until the corresponding authorization and operational gates pass.

## Release boundary

No provider connection, customer registration, OTP delivery, identity evidence collection, production migration, production RLS, session issuance, membership grant, order acceptance, stock reservation, WhatsApp send, payment, supplier/driver activation, deployment or PR merge is authorized by this phase.
