# Phase 22 — WhatsApp serialization and lifecycle verification

## Branch and dependency
- Branch: `build/phase-22-whatsapp-serialization`
- Parent: Phase 21 head `9fc4be821404ade44375c197b2e3f3dd7489b899`
- Depends on draft PR #23 and the earlier stacked Phase 18–20 PRs.
- This phase must not merge or retarget the earlier stack.

## Required transaction boundary

The conversation processor currently performs multiple independent Prisma operations. A sender-level lock must cover the complete read/decide/write cycle, not just the basket update.

Use a PostgreSQL transaction-scoped advisory lock keyed by a stable, collision-resistant hash of the normalized E.164 sender. Acquire it with `pg_advisory_xact_lock` on the transaction client that performs the state mutations. Never use a session-level advisory lock with a pooled connection.

The same transaction must:
1. Re-read the durable inbound row and return if already processed.
2. Re-check opt-out and current consent before any automated response.
3. Resolve exactly one active buyer contact.
4. Read and mutate the conversation/basket.
5. Persist quote/order idempotency and mark the inbound message processed.
6. Commit only after all state changes succeed.

Refactor quote and order services to accept a Prisma transaction client when invoked from this workflow; they must not open nested transactions. Preserve their standalone transaction behavior for other callers. Keep serializable retry handling bounded and retry only recognized transient transaction conflicts.

Opt-out handling must revoke consent durably before or atomically with marking the inbound message processed. A concurrent normal message must re-check consent after it acquires the sender lock.

## STOP/opt-out lock participation

The webhook ingestion transaction must acquire the same transaction-scoped advisory lock used by inbound processing before revoking consent for each STOP sender. When a webhook payload contains multiple opt-out senders, acquire locks in sorted E.164 order to avoid lock-order deadlocks. The lock and consent revocation remain in the same ingestion transaction as receipt, inbound row and outbox persistence.

The implementation now applies this lock in `lib/services/whatsapp-webhook-ingest.ts`. This closes the identified lock-participation gap for the current two-connection design: if normal processing owns the sender lock first, STOP waits for it to finish; if STOP owns it first, normal processing waits and then reads the committed revoked consent. This does **not** make the existing processor's business mutations atomic with its lock transaction. The shared-transaction refactor and real PostgreSQL race test remain mandatory.

## Required PostgreSQL integration coverage

The CI PostgreSQL service is already configured and `JATA_FOODS_INTEGRATION=1` is set. Add integration tests that use a dedicated test schema/database and real Prisma connections:

- Two distinct concurrent ADD messages from the same sender both survive in the basket.
- Re-delivery of the same provider message ID applies once.
- Concurrent STOP and ADD: STOP revokes consent and no subsequent automation response is generated.
- Concurrent duplicate ACCEPT produces exactly one order and one quote transition.
- Full CATALOG → ADD → CART → QUOTE → staff publication → ACCEPT flow.
- Unmatched/ambiguous identities and revoked consent never create a buyer basket or order.
- Accepted order is `PENDING_APPROVAL`; assert no payment, stock reservation/movement, supplier purchase order, or delivery is created.
- Two workers cannot own the same unexpired outbox lease.
- Expired lease can be reclaimed; stale lease token cannot complete/fail the new lease.
- Retry limit dead-letters a poison event; replay requires an explicit audited operation.

Tests must clean up only their own fixtures and must never point at a production database.

## Safe error handling
Populate `WhatsAppInboundMessage.processError` with a short stable error code/category and bounded diagnostic identifier only. Do not store message text, phone numbers, access tokens, webhook payloads or raw provider errors in this field. Keep detailed errors in restricted server logs with redaction.

## Non-goals and release controls
- No live WhatsApp send or Meta number migration.
- No Paystack charge, refund or payout.
- No supplier approval/activation, purchase order transmission or courier activation.
- No stock reservation or dispatch.
- No production schema migration, worker activation or deployment.

Defaults remain:
- `WHATSAPP_WORKER_ENABLED=false`
- `WHATSAPP_PROVIDER=mock`
- `ENABLE_LIVE_WHATSAPP=false`

## Acceptance gates
- Prisma validation/generation, typecheck, lint, unit tests and production build pass.
- PostgreSQL integration/concurrency tests pass on the exact PR head.
- Security review confirms transaction lock scope, opt-out precedence, idempotency and staff authorization.
- Owner explicitly approves any later provider/worker/production activation.


## Implementation status — preliminary sender lock

The current branch adds `processWhatsAppInboundMessage` wrapper that:
- reads the durable inbound message's normalized `fromE164`;
- opens a Prisma transaction;
- acquires `pg_advisory_xact_lock(hashtextextended(fromE164, 0))`;
- runs the existing inbound processor while that transaction remains open.

This provides a cross-worker same-sender serialization gate as long as all inbound processing paths use this exported entry point and the database pool can provide a second connection for the processor's existing Prisma calls.

**Known limitation:** existing business mutations still execute through the root Prisma client on separate connections, not the lock transaction client. Therefore this is not an atomic transaction across inbound message, consent, basket, quote/order, and processed marker. It can also consume one pool connection while the processor uses another. Before release, refactor the processor and its called services to accept and use the same `Prisma.TransactionClient`, then move the lock and all state operations into that one transaction. Add real PostgreSQL concurrency tests and pool-size-one/deadlock coverage. Until those gates pass, this branch is an intermediate implementation only and must remain draft/unmerged.
