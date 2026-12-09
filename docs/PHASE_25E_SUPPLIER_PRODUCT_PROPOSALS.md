# Phase 25E — supplier product proposals and controlled publication

**Status:** Source implementation is present on draft PR #52, but all proposal APIs are hard-disabled. Exact-head CI and independent review remain pending. No production migration or deployment has occurred.

## Current operational gates

- `isSupplierProductProposalSchemaReady()` in `lib/services/supplier-workspace-api-availability.ts` returns `false`. The proposal model exists in `prisma/schema.prisma` and its SQL remains review-only at `prisma/review-only/phase-25e-supplier-product-proposals.sql`; it is absent from the active migration directories. The repository migration plan says the six existing SQL files are an incomplete history and must be reconciled before a new deployable migration is approved. Do not enable the API until an ordered, reviewed migration is approved and applied through the authorized migration process.
- `isSupplierCommerceAuthenticationSupported()` returns `false`. There is no supplier login callback, supported identity assertion verifier, or HTTP-only supplier-session cookie issuance/rotation/logout lifecycle. `issueSupplierCommerceSession` is an internal primitive and has no production route caller. Do not enable supplier workspace APIs until a real supplier login flow is implemented and reviewed.
- The supplier proposal, quote-discovery, quote-offer and supplier-offer routes return a non-disclosing 404 before resolving sessions or querying application data. Staff proposal queue/review routes also return 404 while the proposal schema gate is closed. No environment variable bypass is provided.

## Source implementation (not operationally enabled)

- Supplier submission accepts only a server-resolved supplier session with current `OFFER_WRITE`, approved supplier status, valid food-safety evidence, an active supplier principal and an existing category. Identity, supplier and membership rows are revalidated in the write transaction.
- Proposal review remains **OWNER-only**. The decision transaction locks the proposal and supplier, resolves the actor from the opaque staff-session bearer using authoritative database rows, and requires the current `OWNER` role, active account, unrevoked/unexpired session, enforced and enabled verified MFA, and recent MFA. Session, staff and MFA rows are held with shared locks through the decision; the state, product/price creation and audit write commit atomically. Procurement's `supplier:review` permission and supplier capabilities are not review authority.
- Approval creates a new active global `Product` and KES `ProductPrice`; it does not create a purchase order, reserve stock/capacity, message a supplier, charge or dispatch. Rejection does not publish a product.
- The proposal model and review-only DDL link `reviewedByStaffUserId` to `StaffUser`; no active migration was created.

## Deliberate boundaries

- Suppliers cannot directly create or modify global catalogue records, choose a final SKU, or publish a price.
- Proposal unit price is a proposed public KES price and is distinct from `SupplierProduct.unitCost`.
- No document upload or independent food-safety evidence-verification workflow is included.
- Supplier-side UI remains blocked until the supported login flow exists.
- The anonymous supplier application endpoint is a lead-intake flow, not supplier identity authentication or membership approval.

## Validation and deployment record

- No schema migration, production database change, Railway/Vercel deployment, WhatsApp activation, payment, payout, supplier commitment or dispatch was performed.
- The exact PR head previously had no GitHub status checks; only checks on a different SHA were successful.
- Exact-head local `npm ci` completed with lockfile unchanged, but the pinned Prisma schema engine could not be fetched from the official distribution host in this sandbox. Official Prisma schema validation/generation and database-backed tests remain blocked pending an authorized runner.
- Real PostgreSQL integration tests are added for proposal authorization/revocation and supplier-membership revocation ordering. They must pass on the CI disposable PostgreSQL database before acceptance; skipped local runs do not count as evidence.
