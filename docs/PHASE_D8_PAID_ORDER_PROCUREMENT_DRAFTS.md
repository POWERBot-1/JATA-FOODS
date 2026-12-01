# Phase D8 — paid-order supplier procurement drafts

> **Historical phase snapshot:** superseded by [Phase E commerce integrity](PHASE_E_COMMERCE_INTEGRITY.md). Descriptions below reflect the earlier phase, not current service signatures or controls. Production activation remains blocked.

The service creates supplier-specific DRAFT purchase orders from a KES customer order whose stored status is `PAID`. That status alone is **not proof of payment**. This internal primitive must remain unexposed until payment verification, authenticated staff authority and transactional revocation are independently enforced.

- The service checks an OWNER/PROCUREMENT staff session row with enrolled and recently verified MFA. The supplied session ID is not a bearer credential and the service itself does not authenticate the caller.
- Every non-JATA-stock order line must be assigned to exactly one approved supplier.
- Supplier offers are rechecked for active availability, current food-safety approval, KES currency, positive cost and quantity, minimum quantity, cold-chain capability and a confirmation no older than 24 hours and not in the future. Quantities for all lines assigned to the same supplier/product offer are added with exact decimal arithmetic before checking availability and capacity.
- Purchase-order lines retain the customer order line and supplier offer references. Reuse of a plan requires the same customer order, suppliers, line assignments, quantities, product/offer references and costs; changed or partial plans are refused. Purchase-order numbers use a deterministic hash of the complete plan and supplier IDs, rather than collision-prone ID prefixes.
- Disposable PostgreSQL tests cover aggregate quantities, exact replay, changed assignments/lines/costs, plan-key prefix collisions and a forced competing-plan schedule. Serialization errors are not retried by this service.
- Supplier POs remain DRAFT; no approval, transmission, supplier notification, reservation, payment, spend or dispatch is performed. JATA_STOCK lines are not sent to supplier procurement.

**Remaining boundaries:** availability is checked within one draft plan but is not reserved or decremented across different plans/orders, so this does not guarantee supplier stock. There is no verified payment evidence, supplier commitment, production caller authentication, reviewed session/principal revocation serialization, production audit enforcement or independently tested database privilege boundary. Review idempotency and plan-key enforcement under all writers, failure/retry schedules and migration constraints before activation. No route, production migration or provider integration is enabled by this work.
