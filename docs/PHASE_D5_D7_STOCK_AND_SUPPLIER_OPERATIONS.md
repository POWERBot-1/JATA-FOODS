# Phase D5–D7 — quality release, stock controls and supplier PO acknowledgement

> **Historical phase snapshot:** superseded by [Phase E commerce integrity](PHASE_E_COMMERCE_INTEGRITY.md). Descriptions below reflect the earlier phase, not current service signatures or controls. Production activation remains blocked.

## Quality release
- Only OWNER or PROCUREMENT with an active staff session, enrolled MFA and recent verification may release a lot.
- The lot must be classified as JATA or SUPPLIER-owned, remain in QUARANTINE, be unexpired, have an active product/location and satisfy cold-chain evidence requirements.
- Supplier-owned stock is rechecked against current supplier approval, food-safety validity and custody.
- Release records a quality reference, inspection notes, reviewer and timestamp. Quantity becomes available only after the quality gate.

## Stock decrease adjustments
- Only OWNER or PROCUREMENT with recent MFA can record an evidenced decrease against classified AVAILABLE stock.
- The amount cannot exceed available, unreserved quantity.
- Positive corrections are deliberately excluded: they must enter through receiving and inspection, never an adjustment shortcut.
- A stock movement and audit event are written transactionally.

## Reservations
- Reservation uses an idempotency key, a classified AVAILABLE lot, bounded quantity and expiry no more than 30 minutes ahead. Replay requires the same lot, exact decimal quantity, expiry and order-line association; changing or omitting an existing association is rejected.
- A conditional stock update and SERIALIZABLE transaction are exercised by a gated PostgreSQL test that forces two transactions to read the same lot before competing for insufficient stock. Only one succeeds in that tested schedule; serialization errors must be handled by a future caller.
- Reserved quantity is separately tracked from available quantity.
- Release restores eligible stock and records RELEASE; expired reservations are marked EXPIRED. Repeated release is idempotent for RELEASED/EXPIRED and refuses CONSUMED instead of reporting it as released. No background expiry worker is enabled by this change.
- CONSUMED is modelled for later fulfilment integration but no dispatch/consumption path is activated.
- **Activation blocker:** this primitive does not authenticate callers, establish tenant or supplier entitlement, verify that the optional `orderLineId` exists or belongs to the lot's product/customer, or enforce an approved complete lifecycle. Its idempotency key is global. Production integration requires those controls, revocation/quality/expiry races, reconciliation and independently reviewed database constraints and privileges.

## Supplier purchase-order acknowledgement
- Requires active supplier membership with explicit ORDER_ACKNOWLEDGE.
- Supplier identity and purchase-order supplier attribution must match.
- Only SENT purchase orders can be acknowledged; status transition is conditional and supplier-audited.
- Acknowledgement does not approve procurement spend, mark customer payment paid, dispatch goods or authorize fulfilment.

## Boundaries
These are service-layer primitives only. No HTTP routes, migrations, live inventory activation, customer checkout, payment provider, delivery dispatch or background worker was activated. All schema changes remain on the open draft PR branch pending review and CI.
