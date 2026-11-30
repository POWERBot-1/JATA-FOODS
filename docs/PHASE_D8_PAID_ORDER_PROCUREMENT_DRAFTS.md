# Phase D8 — paid-order supplier procurement drafts

The service creates supplier-specific DRAFT purchase orders from an already-PAID KES customer order.

- OWNER/PROCUREMENT staff session with enrolled and recently verified MFA is required.
- Every non-JATA-stock order line must be assigned to exactly one approved supplier.
- Supplier offer is revalidated for active availability, current food-safety approval, KES currency, minimum quantity, available quantity, capacity, cold-chain capability and availability confirmation no older than 24 hours.
- Purchase-order lines retain both the customer order line and supplier offer references.
- One idempotency key per plan/supplier prevents duplicate draft creation.
- Supplier POs remain DRAFT; no approval, transmission, supplier notification, reservation, payment, spend or dispatch is performed.
- JATA_STOCK lines are not sent to supplier procurement.

This is a service primitive only. It does not advance the customer order status and cannot create procurement for an unpaid or merely confirmed order.
