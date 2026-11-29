# Phase 25 — delivery hardening (incremental, not complete)

## Scope and semantics

Issue [#31](https://github.com/POWERBot-1/JATA-FOODS/issues/31) identified that the response token was deleted before the terminal replay code could use it. The assignment now retains only its SHA-256 token hash and original expiry: before expiry the same assignment and same terminal decision can be replayed without another mutation; the opposite decision, wrong token and post-expiry terminal replay are rejected. The hash remains stored after expiry until an explicit future cleanup is implemented; expiry bounds authorization, not storage retention. Raw tokens are not persisted. Existing terminal rows whose hashes were already cleared cannot be replayed.

An expired OFFERED token can transition its own assignment to EXPIRED once, but it cannot reset a delivery that has been reassigned or advanced. Its hash is cleared at that transition. Acceptance and decline additionally require the delivery to still be assigned to that driver. Mutations, tracking and audit writes remain in serializable transactions, with bounded conflict retry. No provider is contacted.

`delivery-assignment.integration.test.ts` uses synthetic records in a disposable PostgreSQL database and covers job creation/replay, acceptance and decline replay/decision reversal, expiry and reassignment, stale offers, competing offers, conflicting legacy rows, same-token concurrent acceptance, driver availability and selected eligibility changes. These tests exercise actual PostgreSQL transactions, not production or external drivers.

## Status and remaining gates

- **PASS (limited scope):** [Push CI 46243133181](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46243133181) passed the full test suite with disposable PostgreSQL, typecheck, lint and build on exact commit `e17d7b98fd6e424f172136ae6b72af286c7521e1`. Local sandbox cannot download the Prisma engine or run PostgreSQL. This does not establish all Phase 25 invariants.
- **FAIL:** [PR-context CI 46243137950](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46243137950) failed at `npm test` on the same head; its detailed logs were inaccessible in this sandbox. Both checks must be investigated, and a passing push run does not erase the failing PR check.
- **FAIL:** Phase 25 is not complete. Delivery offer and response services have no application route/caller in the current tree. Cancellation, completion, recovery of driver availability and full tracking/proof-of-delivery workflows are not implemented here. Scheduled expiry and hash-retention cleanup are absent.
- **NOT TESTED:** Full security review, partner suspension and partner food-safety eligibility changes, transactional rollback fault injection, all eligibility cases, all simultaneous mutation paths and operational recovery. Serializable transaction assumptions and database-enforced invariants need independent review; direct writes outside these services are not protected by a partial unique constraint.
- **FAIL:** Previous exact-head push CI run [46242106863](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46242106863) failed at `npm test` on `03e40a307b4b62cabc4b4a1cc38d44f0f282756e`; the PR-context run on the same head passed. Failure details were unavailable in this restricted sandbox because the Actions log host could not be reached. Do not dismiss it as a harmless flake. Investigate from an environment with log access and resolve/reproduce it.
- **BLOCKED:** Production migrations, dispatch, payment, live messaging and deployment remain subject to separate owner approval and all release gates. Issue #31 remains open.

## Existing foundation audit

- Supplier application, referral, review, offer and ranking services exist; they are not a complete procurement, goods-receiving or settlement network. Referral and approval restrictions need reconciliation with older phase documents.
- Catalogue, quote and quote-to-order services exist; the WhatsApp processor records responses rather than delivering a complete customer commerce flow. Multi-vendor checkout, payment reconciliation and a complete order lifecycle are not demonstrated.
- Inventory lot and movement models exist, but end-to-end concurrent allocation, expiry/quality enforcement, FEFO, cancellation release and ledger correctness are not proven by these delivery tests.
- Delivery job, matching, offer and response services exist; dispatch communications, lifecycle completion, proof of delivery and real driver operations are not demonstrated.
- The migration control design is `docs/PRODUCTION_DATABASE_MIGRATION_AND_RECOVERY_PLAN.md`. No target database was inspected; there is no versioned migration history or restore rehearsal. The CI schema push is disposable-only and is not a production migration.

## Next acceptance work

Investigate the prior CI failure; run the entire pipeline on the final head. Complete negative, concurrency, authorization and atomicity tests, including partner and service-area changes and stale lease races. Implement authorized route boundaries and delivery completion/cancellation with atomic driver availability recovery, expiry scheduling and bounded proof cleanup. Independently review and prove database constraints and all write paths before considering Issue #31 resolved. Then proceed to supplier/procurement and stock integrity, with no binding commitments or live operations.
