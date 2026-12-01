# Phase D4 — independent supplier receipt review

Staff receipt review is separate from supplier submission. OWNER or PROCUREMENT must use an active MFA-verified staff session and provide a review reference.

- REJECT marks the pending declaration rejected, records reviewer and reason, and creates no inventory.
- ACCEPT rechecks supplier approval/current food-safety evidence, active product, active custody location and cold-chain evidence.
- Acceptance creates a supplier-owned StockLot in QUARANTINE with zero available quantity, records a RECEIPT stock movement and audits the decision.
- Supplier source and legal stock owner are explicitly attributed to the supplier. No JATA stock ownership is inferred.
- The transaction is serializable; a second reviewer cannot accept/reject a receipt already transitioned from PENDING_REVIEW.

Quarantine release and sellable stock remain a separate quality-control decision. This service does not activate a supplier portal, route, migration or production inventory workflow.
