# Phase 20 — gated outbox worker runtime

## Implemented
- Add an authenticated Node.js POST worker endpoint at `/api/internal/whatsapp-worker`.
- Worker is disabled unless `WHATSAPP_WORKER_ENABLED=true`; it also requires a high-entropy server-only `WHATSAPP_WORKER_TOKEN` bearer token.
- Batch size is bounded to 1–50 events and claims use the Phase 19 PostgreSQL `FOR UPDATE SKIP LOCKED` lease primitive.
- A matching, unexpired lease is required to complete or reschedule work. Retry delay is bounded and the attempt limit dead-letters repeated failures.
- The only registered event is `whatsapp.webhook.received`. It verifies that the receipt identified by the SHA-256 aggregate ID exists. The receipt, normalized inbound messages, opt-out revocation and delivery-status events were already committed atomically by webhook ingestion.
- Unknown event types are rejected and retried/dead-lettered; they are never silently acknowledged.
- No provider send, buyer order, payment, delivery, supplier action or production mutation is performed.

## Explicit scope limitation
This is the first worker-runtime slice, not the WhatsApp ordering conversation engine. It acknowledges already-persisted webhook ingestion; it does not yet parse buyer intent, create baskets or quotes, send replies, reconcile message statuses, or perform staff handoff. Those handlers must be added before the worker is enabled for customer-facing use.

## Validation and release gates
- Run full CI on the Phase 20 branch.
- Add disposable-PostgreSQL worker concurrency tests (two concurrent workers must never claim the same active lease).
- Add worker monitoring, schedule configuration, dead-letter alerting and operational replay controls.
- Keep worker disabled and WhatsApp mock-only until Meta credentials, consent controls, staff operations and owner approval are verified.
- Do not merge the stacked PR chain or deploy from this branch until independent review and all acceptance gates pass.
