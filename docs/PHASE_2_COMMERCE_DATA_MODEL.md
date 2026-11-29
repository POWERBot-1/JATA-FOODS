# Phase 2 — Commerce data foundation

This schema is a proposed initial relational model for the standalone JATA FOODS system. It is not yet a deployed database or a production migration.

## Included domains
- Staff identity and role assignments (MFA enforcement flag; actual authentication still to be implemented).
- Buyer organizations, contacts, delivery sites and messaging consent.
- Supplier records and supplier-to-product offers.
- Product categories and catalogue.
- Buyer quotes, orders and order lines.
- Supplier purchase orders and purchase lines.
- Inventory locations, lot/batch records and immutable stock movements.
- Delivery tracking, payment lifecycle, audit events, idempotency records and transactional outbox.

## Important implementation rules
1. Money is stored as fixed-precision decimal with explicit KES currency defaults; application services must calculate totals using decimal arithmetic, never binary floating point.
2. Order and purchase-order status transitions must be enforced in domain services and database transactions; enum columns alone do not enforce transition legality.
3. A payment is not successful because a customer shares a screenshot. Only an authenticated provider event followed by server-side verification may set `verifiedAt` and advance payment state.
4. Do not store raw payment secrets, card data, WhatsApp access tokens or supplier banking credentials in these business tables.
5. Stock is lot-based. Received stock begins quarantined; quality acceptance is a separate authorized action. Availability must be derived from stock movements/reservations, not a manually editable number.
6. Every mutation affecting money, stock, supplier approval, order state or permissions must write an audit event in the same transaction.
7. Outbox events are written in the same transaction as the domain mutation. Consumers must be idempotent.
8. Consent is channel- and address-specific. Revocation must block outbound marketing and applicable service messaging according to policy.
9. Supplier and driver approval, contract acceptance, credit, refunds, payouts, food-safety overrides and production activation remain human-authorized.
10. Add tenant/organization authorization checks in every query/service before exposing buyer-specific data. Never rely on UI filtering.

## Not included yet
- Authentication/session implementation, passwordless login, MFA challenge and recovery.
- Authorization policy enforcement and immutable append-only audit storage controls.
- Supplier RFQ/quote negotiation, procurement approval workflow and supplier scorecards.
- Inventory reservation/FEFO allocation, receiving inspection and recall orchestration.
- Dispatch/carrier contracts, driver identity verification and location tracking.
- Provider adapters, webhook signature verification and payment reconciliation.
- Seed data, migration generation, database connection, integration tests or deployment.

## Migration gate
Before connecting a real database: install and pin Prisma, validate schema with the Prisma CLI, generate the client, create a reviewed migration against an isolated disposable database, and test rollback/recovery. No production database URL is accepted in this phase.
