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

The implementation now applies this lock in `lib/services/whatsapp-webhook-ingest.ts`. This makes STOP ingestion participate in the same sender lock protocol. The inbound processor now acquires that lock and performs its message, identity, consent, conversation, basket, quote/order, and processed-marker operations through the same `Prisma.TransactionClient`. Serializable conflicts retry the entire processing transaction. This establishes the intended atomic transaction boundary in code; the exact-head PostgreSQL concurrency suite passed in CI run #507 on commit `08c08bb3177a3c623db9f8db725d5c7e3147373a`.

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
Populate `WhatsAppInboundMessage.processError` with a short stable error code/category only. Do not store message text, phone numbers, access tokens, webhook payloads or raw provider errors. Outbox `lastError` must also use stable categories rather than raw exception messages; do not emit unredacted diagnostic details.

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


## Implementation status — shared transaction boundary

Implemented on the Phase 22 branch:
- `processWhatsAppInboundMessage` resolves the sender, opens a serializable Prisma transaction, acquires the transaction-scoped sender advisory lock, and passes that transaction client to the complete inbound processor.
- Message re-read, contact resolution, consent checks, conversation/basket mutations, response persistence, and processed marker now use that same transaction client.
- `listMarketplaceProducts` accepts a transaction client for catalogue reads.
- `persistBuyerQuote` and `convertAcceptedQuoteToOrder` accept a transaction client and execute their database work directly on it rather than opening nested transactions. Their standalone PrismaClient callers retain bounded serializable transaction/retry behavior.
- The outer inbound transaction retries bounded Prisma `P2034` serialization conflicts as a complete unit of work.
- Processor unit-test setup now passes transaction-scoped Prisma delegates to the callback.
- The outbox dispatcher records only the stable `INBOUND_PROCESSING_FAILED` code on an unprocessed inbound row when processing throws; tests assert message text and secrets are not persisted.
- Outbox `lastError` now stores a small stable category (`UNSUPPORTED_OUTBOX_EVENT`, `WEBHOOK_INGEST_ERROR`, or `OUTBOX_PROCESSING_FAILED`) rather than raw exception messages.
- Added `process-whatsapp-inbound-message.serialization.integration.test.ts`, which provisions isolated buyer/product/stock fixtures and asserts two distinct concurrent ADD commands are both reflected in the persisted basket. This test runs only when `JATA_FOODS_INTEGRATION=1` against the CI PostgreSQL service.

Still not accepted for release:
- Exact-head CI run #507 passed on commit `08c08bb3177a3c623db9f8db725d5c7e3147373a`: PostgreSQL schema push, TypeScript, lint, full unit/integration suite, build, and zero-high/critical npm audit gate.
- Concurrent ADD, STOP-vs-ADD, concurrent duplicate quote acceptance, and the complete CATALOG → ADD → CART → QUOTE → staff publication → concurrent ACCEPT lifecycle tests passed in that run.
- Worker lease/retry/dead-letter PostgreSQL integration tests cover concurrent claims, expired final leases, reclaimed leases rejecting stale completion/failure tokens, and completion by the current lease owner. An explicit audited dead-letter replay operation is implemented on the current branch; exact-head CI run #521 passed on commit `d1b0c6dcde87fc3a1f84bfd99c01e454583859d2` before the final session-revalidation test was added.
- Quote-to-order service concurrency test asserts one order, one idempotency record, and `PENDING_APPROVAL`; WhatsApp command lifecycle asserts no payment, supplier PO, delivery or stock movement.
- Security review and owner approval.

The transaction-boundary code change is not a release approval. Keep PR #25 draft/unmerged until the full acceptance gates above pass.


## Dependency security remediation
- The CI install on the previous head reported Next.js 15.5.6 and React 19.1.1, plus 10 npm audit findings (including 3 critical and 6 high).
- Next.js and eslint-config-next were advanced to 15.5.29; React and react-dom were advanced to 19.1.2. This addresses the known React Server Components patch gap while staying on the supported Next.js 15 maintenance line.
- The exact-head CI and a fresh dependency audit must pass before release. Do not use `npm audit fix --force`; remaining transitive findings require individual impact and compatibility review.
- Next.js 15 remains in Maintenance LTS through 31 January 2027 per the official support policy.


## ORM and dependency lifecycle remediation
- Migrated from unsupported Prisma ORM 6.16.2 to Prisma ORM 7.10.1, including the PostgreSQL driver adapter, ESM client generation, Prisma config, shared adapter-backed client, and automatic client generation in dev/build scripts.
- Prisma ORM 6 support ended on 19 November 2026. Prisma ORM 7.10.1 is the supported patched line selected for this PostgreSQL application.
- Updated Vitest to 5.1.2, pinned Effect to 3.22.1 and PostCSS to 8.5.34 to address the critical Vitest/Tinypool and high Effect/PostCSS advisory ranges reported by npm audit.
- CI now reports advisory details and fails if any high or critical npm audit findings remain. CI run #456 on commit 8a692c29 reported 0 npm audit vulnerabilities after the Vitest 5.1.2 and Effect 3.22.1 patches; its high/critical audit gate passed. The subsequent test failure was the Vitest resolver not mapping the TypeScript @/ alias to the generated Prisma client; the alias was added to vitest.config.ts and is being revalidated.
- The project does not yet have a committed npm lockfile; reproducible dependency resolution remains a release gate.


## Safe processing error persistence
- On inbound processing failure, the dispatcher writes only `INBOUND_PROCESSING_FAILED` to the matching unprocessed message's `processError`.
- Outbox retry/dead-letter state stores stable categories only; raw exception messages, provider content, phone numbers and tokens are not persisted.
- Unit coverage asserts message text and secret material are absent from the stored error fields.


## Explicit dead-letter replay
- `POST /api/staff/outbox/replay` is a same-origin, session-authenticated staff endpoint with a 4 KiB request-body limit.
- The service revalidates the active staff session inside the replay transaction and permits only `OWNER` or `OPERATIONS` staff with an active account, enabled/verified MFA credential, and a recent MFA verification (five-minute window).
- Only supported, unprocessed `whatsapp.webhook.received` dead letters with a valid webhook aggregate hash can be replayed.
- Replay resets attempts/lease/error state, makes the event immediately eligible, and writes `OUTBOX_EVENT_REPLAYED` in the same serializable transaction. A second replay is rejected.
- Integration coverage verifies successful replay, audit attribution, duplicate replay rejection, unsupported-event rejection, MFA enforcement, and revoked-session rejection.
- The endpoint does not activate the worker or send a WhatsApp message; the worker remains separately disabled by default.


## Latest validation
- CI run #521 passed on commit `d1b0c6dcde87fc3a1f84bfd99c01e454583859d2`: dependency audit, Prisma 7 validation/generation, PostgreSQL schema push, TypeScript, lint, full tests and production build.
- The replay service was further hardened to revalidate the exact active staff session inside the serializable transaction. A revoked-session integration test was added after #521; the latest exact-head CI is pending.
