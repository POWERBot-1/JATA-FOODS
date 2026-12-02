# Phase 25E — supplier product proposals and controlled publication

Status: implementation slice committed to PR #33. CI and code review pending. No production migration or deployment performed.

## Delivered
- Adds `SupplierProductProposal` and `SupplierProductProposalStatus` to the Prisma schema.
- Adds a review-only PostgreSQL DDL artifact at `prisma/review-only/phase-25e-supplier-product-proposals.sql`. It is not an executable deployment step and has not been applied.
- Adds authenticated supplier proposal submission at `POST /api/supplier/workspace/product-proposals`.
- Adds supplier-scoped proposal status retrieval at `GET /api/supplier/workspace/product-proposals`.
- Submission requires an existing verified supplier session, `OFFER_WRITE`, an approved supplier with current food-safety evidence, and a real existing product category.
- Proposal records are attributed to server-resolved supplier and principal IDs. Request bodies cannot set supplier identity, principal identity, publication status or product ID.
- Adds staff queue and review API at `GET/POST /api/staff/supplier-product-proposals`.
- Staff review requires authenticated MFA-backed staff and `catalogue:write`. Current RBAC grants this permission to OWNER only.
- Explicit approval transactionally creates a new ACTIVE global Product and an active KES ProductPrice from the reviewed proposal, marks the proposal approved and writes supplier audit attribution.
- Rejection records reviewer identity, timestamp and review notes without creating a Product or ProductPrice.
- Review rechecks current supplier approval and food-safety evidence and locks the proposal/supplier rows to serialize decisions.
- Tests added for supplier-scoped submission, capability denial, explicit staff publication and supplier evidence lapse.

## Deliberate boundaries
- Supplier proposals cannot create or modify global catalogue records directly.
- Suppliers cannot choose a final SKU or publish prices; staff OWNER selects the SKU during approval.
- Proposal unit price is a proposed public KES price. It is distinct from SupplierProduct.unitCost, which remains supplier-side cost data and is not published as the customer price.
- No document upload or independent food-safety evidence-verification workflow is included.
- No supplier login callback/provider or HTTP-only supplier session issuance/rotation/logout route is implemented. The supplier session issuer remains an internal primitive only, so these endpoints are not yet usable by real supplier accounts.
- Adds an OWNER-gated staff review workspace at `/staff/catalogue/proposals`, linked from the supplier applications page. Supplier-side workspace UI remains blocked until a reviewed supplier login callback and cookie lifecycle exist.
- No migration, Railway deployment, production database change, WhatsApp activation, payment, payout or dispatch activation.

## Validation
- Automated tests added; NOT RUN locally.
- Prisma schema validation/generation, typecheck, lint and build: NOT RUN locally.
- GitHub Actions exact-head run required; no pass is claimed until complete.
- SQL artifact is review-only and not applied.
