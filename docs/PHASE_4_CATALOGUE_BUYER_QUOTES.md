# Phase 4 — catalogue, buyer eligibility and quote drafting

## Added
- Standard and buyer-specific catalogue price records in the Prisma schema.
- Pure quote-drafting domain function.
- Active-buyer and active-product eligibility checks.
- KES-only quote guard, minimum order quantity, price effective-window validation and buyer-specific price precedence.
- Duplicate line rejection, deterministic integer minor-unit calculations, delivery fee/discount validation and quote expiry.
- Unit tests for price precedence, inactive buyers/products, stale prices, minimum quantities, duplicates and discount bounds.

## Boundaries
- No database query or persistence has been wired yet.
- No public catalogue, basket, customer login or WhatsApp ordering endpoint exists yet.
- Quote drafting does not reserve stock, promise availability, create supplier purchase orders or collect payment.
- Buyer-specific pricing must be protected by organization authorization when repository-backed services are implemented.
- Quotes must remain drafts until the buyer and any required internal approver explicitly accept them.
