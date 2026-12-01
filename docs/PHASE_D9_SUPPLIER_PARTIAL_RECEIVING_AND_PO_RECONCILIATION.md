# Phase D9 — supplier partial receiving and purchase-order reconciliation

> **Historical phase snapshot:** superseded by [Phase E commerce integrity](PHASE_E_COMMERCE_INTEGRITY.md). PO-linked receipt advancement is currently blocked by the unverified-payment boundary; the mechanics below are exercised with that boundary mocked.

Supplier receipt declarations can optionally reference a specific purchase-order line.

## Submission controls
- Supplier principal must have active supplier membership with explicit INVENTORY_WRITE.
- PO line must belong to the submitting supplier and product.
- PO must already be ACKNOWLEDGED or PARTIALLY_RECEIVED.
- Accepted quantity plus all pending-review declarations plus the new declaration cannot exceed ordered quantity.
- Receipt declaration remains PENDING_REVIEW and does not create stock.

## Independent review
- OWNER/PROCUREMENT with active MFA-verified staff session reviews each receipt.
- Rejection does not alter PO received quantity or create stock.
- Acceptance creates supplier-owned stock in QUARANTINE with zero sellable quantity.
- Accepted quantity is atomically added to the linked PO line, bounded by ordered quantity.
- PO moves to PARTIALLY_RECEIVED, or RECEIVED only when every PO line is fully received.
- Supplier receipt, stock lot, stock movement, PO quantity and audit event are committed in one serializable transaction.

## Operational boundaries
- Receipt acceptance is not quality release. Quarantined stock remains unavailable until independent quality release.
- Generic supplier receipts without a PO line remain supported, but do not change PO progress.
- This phase does not create procurement approval, send POs, authorize spend, mark customer orders paid, trigger customer fulfilment, or dispatch drivers.
- Existing delivery services remain isolated behind their existing synthetic-test containment. No live dispatch path was enabled.
