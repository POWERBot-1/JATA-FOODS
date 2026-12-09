# Phase 25C — supplier identity/session foundation

Status: **implemented as server-side primitives and a read-only workspace endpoint; identity-provider integration remains blocked.**

## Delivered
- Added supplier-specific commerce session issuance and resolution in `lib/services/supplier-commerce-sessions.ts`.
- Supplier issuance requires a previously persisted, verified external identity mapping whose principal is ACTIVE and kind SUPPLIER.
- Issuance requires exactly one active membership belonging to an APPROVED supplier. It never creates principals, external identity mappings or memberships.
- Raw credentials are opaque random tokens; only SHA-256 token digests are persisted in the existing commerce session table.
- Resolution rejects malformed, expired, revoked, rotated, suspended, non-supplier and non-member sessions.
- Supplier membership and supplier scope are reloaded from the database. If the identity has multiple active supplier memberships, resolution fails closed until a separate audited context-selection flow exists.
- Added a separate `jata_supplier_session` cookie name; it does not reuse the customer cookie.
- Added `GET /api/supplier/workspace/offers`, which returns only the server-resolved supplier's offers and requires the `OFFER_READ` capability. It is read-only and no-store.
- Added unit tests for supplier/customer principal separation, membership ambiguity, invalid credentials and server-side supplier scoping.

## Provider boundary — not yet implemented
No identity provider is currently selected or connected. There is no HTTP callback route in this milestone. The session issuer is a server-only primitive and MUST only be called from a future callback that validates signature, issuer allow-list, audience, nonce, expiry, replay and account-linking proof. Never call it from a browser request or accept supplier ID/principal ID claims from the client.

A future identity integration must establish verified identity-to-principal mappings through a separately reviewed and audited owner-governed onboarding process. Do not bootstrap a supplier principal from an application form, email address, phone number or untrusted provider profile.

## Not delivered
- Supplier identity provider configuration, callback, proofing or principal creation.
- Supplier session HTTP cookie issuance/rotation/logout routes.
- Supplier workspace UI.
- Supplier offer write APIs. Existing `upsertSupplierOffer` is a staff-authorized service; it must not be exposed directly to suppliers. A separate transaction must enforce supplier membership `OFFER_WRITE`, supplier ownership and audit actor attribution.
- New product proposals or global Product creation.
- Private document upload/storage.
- Production migrations, deployment or provider activation.

## Validation
- Automated tests were added but not executed by this agent.
- Typecheck/lint/build not run locally.
- GitHub Actions must pass for the latest PR head before acceptance.
- No production database or Railway configuration was changed.
