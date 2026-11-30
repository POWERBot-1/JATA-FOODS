# Phase C3 — explicit buyer capability authorization

Status: **pure authorization policy and unit tests committed; not wired to routes or database**.

- A request is allowed only when the principal is an ACTIVE CUSTOMER, tenant is ACTIVE, membership is ACTIVE, tenant/principal identifiers match exactly, the membership is not expired, and the requested capability is explicitly present.
- Role names are descriptive and grant no implicit capabilities. In particular BUYER_ADMIN and BUYER_APPROVER do not automatically grant PURCHASE_APPROVE.
- Missing, mismatched, malformed-expiry, suspended, pending, revoked or expired context fails closed.
- This module is a pure policy function. A future server-side loader must fetch the membership from trusted database state on each sensitive operation and pass that exact context. Never accept tenant, principal, role or capability claims from request bodies, query parameters, headers or WhatsApp messages.
- No RLS policy, transaction-bound tenant context, route middleware, invitation acceptance or membership grant service is enabled by this increment.

No production migration, DB write, provider activation, customer access, WhatsApp send, payment, deployment or merge is authorized.
