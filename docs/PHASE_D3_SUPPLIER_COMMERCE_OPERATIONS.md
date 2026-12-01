# Phase D3 — supplier offer and stock receipt operations

> **Historical phase snapshot:** superseded by [Phase E commerce integrity](PHASE_E_COMMERCE_INTEGRITY.md). Descriptions below reflect the earlier phase, not current service signatures or controls. Production activation remains blocked.

## Supplier offer updates
- `updateOwnSupplierOffer` accepts only supplier and principal identifiers from a trusted server-side identity context.
- It reloads active supplier membership, approved supplier status, active supplier principal, expiry and explicit `OFFER_WRITE` capability inside the transaction.
- Current food-safety verification, active product, KES pricing bounds, quantity/capacity bounds, lead-time bounds, and price-validity window are enforced.
- Writes are attributed to the supplier principal through `SupplierAuditEvent`.

## Stock receiving
- `submitSupplierStockReceipt` requires explicit `INVENTORY_WRITE` capability.
- The supplier must submit to its own active custodian location or an active `PARTNER_HUB`.
- Quantity, lot code, expiry and temperature fields are bounded.
- The submission creates a `SupplierStockReceipt` with `PENDING_REVIEW`; it does not create a `StockLot`, change stock balances, release quarantine, or publish inventory.
- Receipt submissions are attributed to the supplier principal.

## Separation of duties
Only a separate staff review workflow may accept a receipt, inspect evidence, create a quarantined stock lot and record custody. A supplier cannot self-approve its receipt, classify JATA ownership, or make inventory sellable.

## Not activated
No supplier-facing HTTP routes, identity provider, cookies, session issuance, migrations or production inventory writes are connected. The functions are server-side service primitives and require a future authenticated route adapter.
