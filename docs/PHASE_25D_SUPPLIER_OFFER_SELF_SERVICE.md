# Phase 25D — supplier offer self-service

Status: **supplier-authorized offer update service and API implemented; identity-provider and end-to-end acceptance remain blocked.**

## Delivered
- Added `upsertSupplierOwnedOffer`, a separate supplier-owned write path. The existing staff-authorized `upsertSupplierOffer` remains unchanged.
- Added `POST /api/supplier/workspace/offers` alongside the read endpoint.
- Requires the distinct supplier session cookie, verified supplier principal, active approved supplier membership, and `OFFER_WRITE`.
- Enforces same-origin requests and an 8 KiB JSON body limit.
- Never accepts supplierId, principalId, membershipId or actor identity from request JSON. Scope and actor attribution come from the server-resolved session.
- Re-locks and revalidates the commerce session, supplier principal, supplier and membership inside the write transaction, closing the race where a session is revoked after request authentication.
- Rechecks current supplier approval, food-safety verification and expiry, membership status/expiry/capability, active global product, cold-chain requirements, numeric bounds and offer validity.
- Uses existing offer capacity ledger checks before reducing an existing offer's available/capacity quantities.
- Writes supplier audit events attributed to the authenticated supplier principal.
- Adds unit tests for authorized writes, missing capability, stale membership capability, expired food-safety evidence and inactive products.

## Boundaries
- Suppliers can only create/update an offer for an existing ACTIVE global catalogue product. They cannot create or publish global products.
- No supplier-side product proposal model, staff publication workflow, UI, or document upload is included in this slice.
- No supplier identity provider, callback, verified account-linking or session-cookie issuance route is included. Session issuance remains an internal server-only primitive; until the provider boundary exists, there are no live supplier logins.
- No migration, Railway deployment, live provider activation, payment, payout or dispatch changes.

## Validation
- Tests added but not run locally.
- Typecheck, lint and build not run locally.
- Exact-head GitHub Actions must complete successfully; code review and security review remain required.
