# Phase 25B — supplier membership governance API

Status: **implemented on the Phase 25 draft branch; awaiting exact-head CI and review.**

## Purpose
Provide a protected staff API for reviewing current supplier memberships and granting or revoking supplier workspace capabilities after a supplier identity has already been independently verified and represented by an active SUPPLIER CommercePrincipal.

## API
- `GET /api/staff/supplier-memberships`: lists at most 200 memberships for approved suppliers. Requires an authenticated staff session with recent MFA and `supplier:read`.
- `POST /api/staff/supplier-memberships`: grants an explicit membership role and capability set. Requires same-origin request, JSON, authenticated staff session, recent MFA, `supplier:review`, and the existing service's OWNER + `SUPPLIER_MEMBER_MANAGE` capability check. The service additionally verifies that the supplier is APPROVED and the principal is an ACTIVE, non-revoked SUPPLIER principal. The service records the grant in the audit log.
- `DELETE /api/staff/supplier-memberships`: revokes an active membership. Requires the same origin, session and permission gates; the existing service enforces OWNER + `SUPPLIER_MEMBER_MANAGE` and records the revocation.

All responses are `Cache-Control: no-store`. Request bodies are size-limited and validated. No identity or principal is created by these endpoints.

## Security boundary
- A supplier ID, principal ID, role or capability supplied by a caller is not accepted as proof of identity or authority.
- This API cannot activate or create a CommercePrincipal.
- The identity must already exist as a separately verified, ACTIVE SUPPLIER principal.
- No supplier login, supplier session issuance or supplier self-service workspace is enabled by this change.
- No product catalogue, public pricing, stock, payment, WhatsApp or delivery state is changed by membership grant/revocation.
- The domain service remains the authoritative transactional control, including OWNER and explicit capability checks, database locks, membership state checks and audit events.

## Validation
- Existing `supplier-memberships.test.ts` already covers OWNER-only grants, denial of Procurement grants, explicit capability enforcement, revocation and supplier-scoped membership loading.
- New API route is awaiting exact-head GitHub Actions typecheck/lint/test/build.
- No production database migration, environment change or deployment was performed.

## Remaining Phase 25 work
1. Select and integrate an independently reviewed supplier identity proofing/authentication provider or implement a reviewed first-party verified identity flow.
2. Add supplier-only session issuance and resolution with kind=SUPPLIER; do not relax the existing CUSTOMER-only session functions.
3. Build supplier self-service workspace APIs and UI using server-resolved principal and active membership; never trust browser-supplied supplier IDs.
4. Build supplier product proposals and staff-controlled product/price publication.
5. Integrate approved private document storage and independent evidence verification.

This milestone provides controlled membership administration only. It does not satisfy full Phase 25's end-to-end supplier onboarding and product publication definition of done.
