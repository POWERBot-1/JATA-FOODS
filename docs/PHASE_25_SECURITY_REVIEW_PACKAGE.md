# Phase 25 delivery security review package

**Status: BLOCKED — independent review not performed or approved.** This is an engineering handoff, not a security certification. Snapshot 2026-11-29. PR author and agent cannot supply independent sign-off. The repository collaborator listing visible to this session returned only `POWERBot-1`, the PR author. Owner must appoint a qualified independent reviewer with access to the exact final commit, test environment and relevant operational design. Do not put credentials or production data in this package.

## Scope and trust boundaries

Review `lib/services/{create-delivery-job,offer-delivery-assignment,respond-to-delivery-assignment,transition-delivery,confirm-delivery-availability,expire-delivery-assignments}.ts`, the staff delivery and driver availability routes, the internal expiry route, Prisma delivery models and delivery integration/route tests. Test against disposable PostgreSQL only. Delivery changes do not authorize live driver contact, courier dispatch, payments or production activation.

## Review checklist and preliminary findings

| Area | Status | Evidence, risk and required independent action |
| --- | --- | --- |
| Staff authorization | NOT TESTED independently | Staff routes check origin, session and role. Sensitive mutations revalidate session, account, MFA and role inside serializable transactions. Independently test revoked/expired sessions, stale MFA, role changes and forged requests during mutations. |
| Tenant isolation | BLOCKED | The schema has no explicit tenant boundary for delivery; this is a single-business model, not demonstrated multi-tenant isolation. Do not expose it to other businesses. Review scoping, operator access and future data segregation. |
| Offer and response API | NOT TESTED independently | Sandbox-only routes are default-off, require mock provider and explicitly refuse production mode. Staff offers use origin, session, role and transactional MFA checks; sandbox responses use an origin check, signed proxy IP and rate-limited bearer token. No delivery transport exists. Do not distribute tokens or contact real couriers. Independent review of rate limiting, token delivery, logging, revocation and production design remains required. |
| Response tokens and replay | NOT TESTED independently | Tokens are 192-bit random bearer secrets; only SHA-256 hashes persist. Same-decision terminal retries are bounded by original expiry; reverse decisions fail. Expired offers can be swept, terminal hashes pruned. Verify concurrent retry/expiry and retention; scheduler is disabled and therefore actual retention is not bounded. |
| Races and idempotency | FAIL | PostgreSQL tests cover selected simultaneous offers, responses, cancellation, expiry, and availability replays. PR CI [46245205722](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46245205722) failed the competing-offer test with truncated diagnostics. A later stress run [46245556500](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46245556500) exposed an adapter-level `40001` conflict missed by the previous `P2034`-only retry. The bounded-retry fix passed full CI and ten stress repetitions in both contexts on `8440ae3609f016462933cca576988c47b6c7d1e2`, but does not establish the earlier failure's cause. No partial unique constraints enforce active assignment invariants against direct database writers. Review all write paths, retry behavior, inconsistent legacy records and remaining interleavings. |
| Audit integrity and rollback | FAIL | Audit/tracking writes share transactions with state mutations and tests inject audit failures. The `AuditEvent` table is not technically immutable against privileged database users. Design append-only protections, retention, alerting and tamper evidence; test other partial failures. |
| Delivery proof and return | FAIL | Completion and return are **staff attestations**, not verified proof of delivery, return custody, authenticity or existence of an object. Reference strings are not a secure upload or access-control system. Return evidence is hashed in the audit metadata, which does not establish its authenticity. Review privacy, authorization, storage validation, malware scanning and lifecycle. Do not infer stock receipt, refund or customer notification. |
| Worker permissions and scheduling | BLOCKED | The worker is default-off with a separate bearer secret and bounded batch. No production scheduler, monitoring or alerting has been configured or tested; job success is not evidence of alert delivery. Review secret rotation, origin/network restrictions, replay/abuse, timeout, overlapping jobs and recovery before activation. |
| Infrastructure / migrations | BLOCKED | CI uses disposable `prisma db push`; there is no approved migration history or staging recovery drill. No production schema change is authorized. |

## Evidence and reviewer sign-off template

1. Exact commit and PR link; reproducible disposable database setup and test commands.
2. Findings with severity, affected paths, exploit preconditions, remediation commit and retest results. Pay particular attention to authorization, transaction and cross-driver races.
3. Reviewer's name, independent affiliation/role, review date and explicit approval or rejection. This must come from the reviewer, not this document's author.
4. Record any residual risk and owner acceptance separately; independent review does not authorize a live rollout.

## Historical CI evidence limitation

Runs [46242106863](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46242106863) and [46243137950](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46243137950) failed in `npm test`; their annotations report only exit code 1. GitHub Actions API reports zero uploaded artifacts for both runs, and the historical workflow did not upload a test report. Direct job/run log retrieval redirects to hosts unavailable under this sandbox's outbound policy. A separate runner-based retrieval attempt [46244133226](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46244133226) reported retrieval failure for both logs. Repository history and successful subsequent runs cannot establish the cause. An authorized operator with log access should inspect the originals; until then root causes are **unresolved**, not passes.
