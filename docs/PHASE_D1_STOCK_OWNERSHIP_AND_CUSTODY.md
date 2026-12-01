# Phase D1 — explicit stock ownership and physical custody

## Model
- `StockLot.stockOwnerType`: UNCLASSIFIED, JATA, SUPPLIER. Existing lots default to UNCLASSIFIED and therefore cannot be represented as JATA-owned stock in the public catalogue.
- `StockLot.ownerSupplierId`: explicit legal supplier owner when stockOwnerType=SUPPLIER.
- `InventoryLocation.custodianSupplierId`: identifies a supplier physically holding stock at a supplier-controlled location. A location without this value is treated as JATA-controlled only for the JATA-owned classification gate.
- Existing `StockLot.supplierId` remains source/provenance and is not treated as legal owner.
- Existing supplier offers remain supplier-owned offer records, not JATA inventory.

## Classification service
`classifyStockLotOwnership` requires a live staff session with recent MFA and OWNER/PROCUREMENT role. JATA-owned classification is OWNER-only and requires JATA-controlled custody. Supplier-owned classification requires an approved supplier with current food-safety evidence. Cross-supplier custody is only accepted when the location is typed PARTNER_HUB.

Classification is one-way from UNCLASSIFIED, requires QUARANTINE and zero available quantity, and records an audit event. It never releases quarantine, changes stock quantity, or publishes stock.

## Catalogue impact
The public marketplace counts a StockLot as JATA fulfilment only when its owner type is explicitly JATA. Unclassified legacy lots are excluded. Supplier offers continue to be shown through their existing approved supplier offer path.

## Not activated
No migration is generated or applied. No production database touched. Existing stock remains UNCLASSIFIED until an owner-authorized migration and evidence-backed classification plan is approved. No supplier account login, self-service inventory editing, reservation or dispatch is activated.
