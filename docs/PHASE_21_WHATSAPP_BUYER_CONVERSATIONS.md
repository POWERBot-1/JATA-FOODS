# Phase 21 — WhatsApp buyer conversations and explicit order acceptance

## Implemented
- Persist one WhatsApp conversation per sender E.164 address, including buyer/contact association, basket, automation state, handoff reason and last response.
- Track inbound message processing state and errors.
- Resolve a sender only when exactly one active contact belongs to an ACTIVE buyer. Unmatched and shared-number senders are routed to human handoff; identity is never guessed.
- Require a buyer-specific GRANTED WhatsApp consent record and block automation if any consent record for the address is REVOKED.
- Deterministic commands: `CATALOG [search]`, `ADD SKU quantity`, `CART`, `SITES`, `QUOTE`, `ACCEPT quote-number site-number`, and `HELP`.
- Reuse existing catalogue, persisted quote and quote-to-order services. Draft quotes require staff publication; quote acceptance requires a registered approver, a SENT unexpired quote, an active delivery site and explicit ACCEPT command.
- Accepted orders remain `PENDING_APPROVAL`; this path does not reserve stock, issue supplier purchase orders, take payment or dispatch delivery.
- The outbox worker now invokes the inbound conversation processor for messages from verified webhook receipts.
- Exact opt-out messages are processed without generating a response. Delivery-status callbacks remain append-only and do not mutate order/payment/fulfilment state.
- The processor stores response text only; it does not send WhatsApp messages.

## Not yet release-ready
- Add transactional per-sender serialization/locking so concurrent inbound messages cannot race basket updates or command state.
- Add PostgreSQL integration tests for end-to-end CATALOG/ADD/CART/QUOTE/staff publication/ACCEPT flows and worker concurrency.
- Add authenticated staff workflow to review/publish quotes and resume/close handoffs.
- Add a controlled, consent-aware response sender and delivery-status reconciliation before any live WhatsApp send.
- Configure a scheduler, worker monitoring, dead-letter alerting and safe replay controls.
- Independent security review and explicit owner approval required before enabling worker, provider sends, production migrations or deployment.

## Safety defaults
- `WHATSAPP_WORKER_ENABLED=false`
- `WHATSAPP_PROVIDER=mock`
- `ENABLE_LIVE_WHATSAPP=false`
- No live payment, supplier onboarding/activation, courier activation, stock reservation or production deployment is performed by this phase.
