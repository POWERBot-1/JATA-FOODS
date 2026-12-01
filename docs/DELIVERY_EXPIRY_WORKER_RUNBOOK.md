# Delivery expiry worker — non-production runbook

**BLOCKED for production.** No scheduler, durable heartbeat, failure escalation or alert destination has been implemented end-to-end, configured or tested. The worker does not manage expiry or deletion of sandbox evidence references or mock objects. This document is not approval to activate a worker or change infrastructure.

## Scope and controls

- `DELIVERY_EXPIRY_WORKER_ENABLED=false` by default. Supply a unique cryptographically random server-only `DELIVERY_EXPIRY_WORKER_TOKEN`; never reuse another worker token or the checked-in example. The endpoint rejects the example placeholder. Rotate and revoke secrets through an approved secrets manager; never include bearer tokens in logs, URLs, tickets or chat.
- `POST /api/internal/delivery-expiry?limit=20` requires the bearer secret, accepts only 1–50, and expires/prunes bounded batches. It does not send messages or dispatch couriers. Repeated or overlapping execution must be safe; the PostgreSQL suite exercises selected overlap and rollback cases.
- `GET /api/internal/delivery-expiry` requires a separate server-only `DELIVERY_EXPIRY_MONITOR_TOKEN`, distinct from the POST worker token. Missing, placeholder or reused monitor secrets fail closed; the monitor token cannot authorize POST. The change is incompatible with existing configurations that reuse the worker credential for GET and requires separately authorized configuration before any staging use. It returns aggregate `expiredOffers`, `expiredProofs`, `oldestAgeSeconds`, `checkedAt` and `alert`. The provisional count/age thresholds default to 50 records and 300 seconds (`DELIVERY_EXPIRY_ALERT_COUNT`, `DELIVERY_EXPIRY_ALERT_AGE_SECONDS`); a breached or invalid threshold returns HTTP 503. These values require owner approval against real workloads. It is a backlog snapshot, **not a heartbeat**, proof that a scheduled invocation ran, or proof of successful alert delivery.
- The service currently relies on external infrastructure for scheduler authentication, network controls, deadlines, alerting, monitoring and a durable heartbeat. None has been implemented end-to-end, deployed or validated here. The authenticated POST and snapshot GET do not themselves constitute a scheduler or an alert-delivery system.

## Required non-production rehearsal before activation

1. Owner approves a staging-only environment, scheduler, alert destination, operator and independent security review. Confirm target identity and non-production database. Do not run production schema-push.
2. Configure a distinct secret, short request timeouts and a recurring POST whose interval and backlog thresholds are approved against expected throughput. Prevent overlapping schedules where feasible, but retain idempotent behavior under duplicate invocations.
3. Record each invocation's timestamp, HTTP status, aggregate counts and duration without logging the Authorization header. Alert on failed/late or absent heartbeat, consecutive 503 responses, increasing expired backlog and unexpectedly long runtimes. Treat GET failure as a monitoring failure, not a healthy empty queue.
4. In disposable/staging data simulate expired offers, already-processed duplicates, failed database/audit writes and a subsequent successful retry. Confirm exactly-once transition/audit behavior and recovery without affecting newer assignments. Verify alerts actually reach the on-call operator.
5. Document observed schedule, failure-injection evidence, heartbeat, alert test, secret rotation and stop procedure with commit and timestamps. Complete independent review before requesting any production authorization.

## Failure recovery

Disable the worker flag or pause the scheduler if unexpected state, elevated errors or unauthorized calls are detected. Preserve request IDs and aggregate metrics, not tokens. Investigate database health and audit/assignment consistency using authorized read-only access. A batch may have committed earlier rows before a later failure; never assume an entire batch rolled back. After fixing the fault and verifying the target environment, retry bounded batches; already-expired rows should not emit another transition. Escalate inconsistent assignments or stale active deliveries to an authorized operator rather than manually rewriting state. Production recovery actions require separate owner approval.
