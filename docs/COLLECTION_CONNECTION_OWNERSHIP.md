# Collection database connection ownership and terminal boundaries

## Status

**Supported architecture decision:** [ADR 0001](adr/0001-collection-supported-ownership.md) formally rejects production adoption of all evaluated candidates at present. A new documented-API-only pg checkout test demonstrates a local ownership primitive, not a complete supported application architecture or a verified deployment budget.

**Strict capacity-release acceptance: BLOCKED.** The running collection path has no exclusive per-read database connection or independently verified operation-specific terminal boundary. It still releases an on-time successful read on Prisma completion; this is a known unverified release path, not proof of remote termination. Failed database-started reads and successful reads that outlast the caller's wait remain quarantined. There is no automatic quarantine recovery, client cancellation, new application pool, driver adapter or production configuration change in this increment. Eight quarantines can exhaust a process. The local experiments below are tests, not application functionality.

## Actual execution and ownership

1. Direct `pages/collections/[collection].tsx` and enhanced `app/api/collections/[collection]/route.ts` both call `boundedCollectionRead`. It creates a process-local read identity and eight-slot lease. This ID is not sent to PostgreSQL and does not identify a backend or statement.
2. `loadCollection` marks database work as started before invoking the dedicated `collectionDb` and `listMarketplaceProducts`. The latter executes `product.findMany` with related data through Prisma. The app does not retain a query handle or exclusive connection for the entire read.
3. `collectionDb` creates a process-global Prisma client with `PrismaPg` and an adapter-owned pg pool configured with `max: 8`, `connectionTimeoutMillis: 1500`, and requested `statement_timeout: 6500`. This bounds the collection pool per process, not other pools or replicas. No interactive transaction currently pins the collection read.
4. In the installed adapter, non-transactional `performIO` calls the pool's `query`, whose pg pool acquires/releases a connection for the query. Thus a read involving multiple statements need not use one backend. The app-level read ID and driver/backend identity are not linked. Pooler mode and behavior remain unknown.
5. `boundedCollectionRead` races the read against its caller wait timer. Neither timer nor HTTP disconnect sends a driver cancellation. The pool/adapter handles driver errors; a rejected read does not establish that every remote operation ended. Process-local state vanishes at process exit. An observed local socket/session cleanup is not a distributed fence across replicas, a pooler or failover.

## Disposable direct-PostgreSQL experiments

`lib/collection-prisma-ownership.integration.test.ts` is gated to the exact loopback disposable CI database. It creates **test-only** external pools: `max: 2` for unpinned statements, `max: 1` for pinned transaction cases, 3.5-second acquisition and 6.5-second statement settings, plus one separate independent observer. Each test owns and closes its Prisma client, pool and observer; no new pool is connected to application routes. Generated SQL markers contain random test-only identifiers, not customer data.

- Two Prisma raw statements in one test read used different `pg_backend_pid()` values when the first connection was checked out by a competing test client. This proves the unpinned pattern **can** switch connections, not that every `findMany` does.
- In an interactive transaction, `pg_backend_pid()` around a generated Prisma model read and a marked slow statement matched; an independently observed active marked query ran on that PID, and a second pool checkout could not acquire the sole worker connection while the transaction was active. This is evidence of local transaction pinning, not a production operation ID or pooler proof.
- After success, the Prisma adapter emitted its worker release and a competing checkout reused the same backend **before** the independent observer checked inactivity. After a server cancellation, adapter release was likewise observed before the separate activity check. The transaction pins during its callback but does not let the application retain the connection across independent terminal verification. A returned cancellation boolean only acknowledges dispatch.
- Previous disposable tests cover eight active lock waiters and ninth refusal, caller disconnect, PostgreSQL statement timeout, late success, duplicate/stale lease completion, direct pg pool reuse, controlled cancellation/termination and isolated process exit. They do not establish atomic cancel-and-fence or safe production quarantine recovery.

## Terminal evidence and release decisions

| Situation | Evidence needed for a strict boundary | Current collection behavior |
|---|---|---|
| Before any database work | Demonstrable failure before acquisition/send | Releases on pre-mark failure; no remote work was started by this path |
| Natural success | Exact operation's complete statement set acknowledged **and** independently verified terminal while ownership is fenced | On-time success releases on Prisma result alone; **strict criterion not met**. Late success is quarantined |
| SQL error or server cancellation | Exact full operation terminal and no other statement or queued work remains, independently verified | Quarantined; a rejection or accepted cancel is insufficient |
| Backend termination | Authoritative matching server/session generation absent after all outstanding sends are fenced; fail closed if observation is incomplete | Quarantined; test observes a specific local backend disappear, not a production release proof |
| Connection loss, cancellation timeout, monitor failure | Independent operation-specific termination despite uncertainty, otherwise none | Quarantined; no automatic release or timer expiry |
| Process shutdown or restart | Old remote work independently terminated and new generation fenced against overlap | In-memory guard disappears; no cross-process guarantee. Restart alone is not proof |

## Candidate ownership boundary, not enabled

A narrowly scoped adapter could use one explicitly checked-out connection per read, with an opaque operation generation, a bounded worker pool and a separately budgeted bounded verifier. All SQL must run on that connection from before the first possible send until verification. A generation fence must prevent stale completion/cancellation from affecting a newer operation. A monitor must authenticate the authoritative database and match backend PID **and** backend start/session generation and exact operation, with fresh visibility, no queued future sends and safe handling of failover and lost responses. A PID, `pg_cancel_backend` boolean, or a momentarily absent marker is insufficient. Hold ownership through verification; only then may the connection and slot be released. A safe cancel primitive needs to remain fenced through the natural-completion/cancel race, including delayed cancellation delivery. If any element is uncertain, quarantine.

A limited test-only version is implemented below; the candidate is **not integrated into the application**. Prisma's interactive transaction returns its connection before an independent application verification step, while rewriting the catalogue with a direct driver would need reviewed SQL/model equivalence, isolation, pagination, timeout settings, adapter support, capacity budgets, monitoring permissions and pooler semantics. A second uncontrolled pool is not acceptable. Neither PID polling nor an ad hoc extra observer is safe to wire into the existing application without these guarantees and authorization. There is no reset endpoint or automatic process recycle.

## Isolated exclusive-connection lab (direct PostgreSQL only)

`scripts/labs/exclusive-postgres.ts` and `lib/exclusive-postgres-lab.integration.test.ts` are experiments, not application bootstrap or a Prisma wrapper. Run only against a disposable, locally controlled PostgreSQL instance with a `ci` user and `jata_foods_ci` database; the exact URL gate is a safety check, **not proof the database is disposable**:

```sh
JATA_FOODS_INTEGRATION=1 DATABASE_URL='postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public' npm test -- lib/exclusive-postgres-lab.integration.test.ts
```

The separate in-memory guard reserves two worker slots before checkout; a third acquisition is refused. It owns a max-two pg pool, one independent pg observer, and at most one transient cancel socket per lease (two total); integration tests additionally open their own observers and local HTTP server. Acquisition timeout is 1.5s; worker statement timeout 6.5s and client query timeout 8s, observer query timeout 2.5s, cancel socket timeout 1.5s. These are resource/test bounds, **not termination evidence**. Each exclusive worker has a random generation and `application_name`; the lab records its PID, backend start, postmaster start and database and executes exactly one tagged test statement. No untrusted SQL is accepted. The separate observer checks the matching identity, exact SQL marker and idle state after driver outcome; a matching active statement remains pending. The lease stays checked out until explicit verification and release; generation and one-shot state fence stale and duplicate calls. Ambiguous errors, failed observation, loss, or cancellation quarantine a slot without expiry. Setup failure also retains its reservation. Shutdown destroys local resources but does not claim remote termination or recovery. Guard state is volatile and does not survive process loss.

The code depends on **pg 8.16.3 internal** `processID`, `secretKey`, and `connection.stream`, plus the wire-format CancelRequest. It assumes the fixed loopback server is a single direct, controlled PostgreSQL instance, an independent observer with sufficient same-role activity visibility, stable server identity, no unseen queued SQL, and no external source capable of delivering a delayed cancellation to a subsequently reused backend. These assumptions are not established for hosting, failover, proxies, poolers, or hostile/multiple actors. The lab is not safe for production. PostgreSQL has no CancelRequest acknowledgment: a closed cancel socket or delayed test dispatch *return* says nothing about when a signal was delivered. SQLSTATE 57014 and even the English message can come from other cancellation sources; statement timeout also uses 57014. Therefore **all lab-initiated cancellation and any observed 57014 quarantine permanently**, including when a canceled statement was observed idle. We cannot rule out another cancellation request that has not yet arrived. The previous experimental recovery based on backend absence was not retained because visibility/identity/privilege and late-signal proof were not established. No manual reset or automatic quarantine recovery exists.

Direct tests exercise active marked work, exclusive checkouts, max-two saturation and third refusal, natural completion and server error with observer verification before reuse, stale/duplicate actions, local dispatch-delay and natural-completion races, another cancel source, timeout/HTTP disconnect, broken workers, backend termination, observer loss and shutdown. A bounded test hook now delays the packet **before socket write**, including past natural completion, and separately drops it or sends a wrong backend key. It is not a test of arbitrary delay *after* network transmission. The older lease stays held while a different backend starts a newer lease; a real 57014 from the old operation cannot release the new one. Reuse of the same backend with an in-flight old cancel is deliberately prevented, so a real old cancellation error after a new generation starts on that same backend is not tested. Synthetic observer mutations test mismatched backend start, label, SQL and state; this is not an actual PID recycle. Tests do not establish a second simultaneous in-flight cancel followed by reuse, process crash/failover, a compromised observer, or all concurrency schedules. Successful local observations are evidence only under the lab assumptions, not a general proof. Strict cancellation/reuse and independently verified recovery remain **BLOCKED**, and the prototype as a whole does not pass the requested strict acceptance.

**Integration assessment:** Prisma's adapter owns query checkout/release, including transaction release before this verifier can act; the current application can issue multiple statements per read. Adopting this direct SQL lab would change query implementation, resource topology, timeout semantics and operation ownership and would need SQL/model equivalence, security, permissions, distributed fencing, failure semantics, and representative pooler/hosting review plus separate owner approval. It is not wired into the application, and no production settings have changed. ESLint rejects ordinary imports of the lab outside the named test (a development safeguard, not a security boundary).

## Driver semantics and release rule

The actual application uses Prisma 7.10.1 `@prisma/adapter-pg` with `pg` 8.16.3. The adapter's `performIO` calls `client.query`; nontransactional calls use pg pool checkout/release. Adapter transaction `commit`/`rollback` calls `client.release()` before an independent observer can verify. **The current Prisma adapter does not provide the required post-verification ownership/release guarantee** for a complete collection read. Neither a Prisma result nor a single transaction callback is a cancellation handle for all statements.

| Mechanism | What is identified or known | What it does **not** prove |
|---|---|---|
| pg `Client.cancel(client, query)` | Installed internal method compares the driver's active query object, connects separately and sends backend PID/key; removes a still-queued query in a different branch | No per-operation token on the wire, delivery acknowledgment, terminal acknowledgment, or safe reuse; active query can change before delivery |
| Lab raw CancelRequest | 16-byte PostgreSQL protocol packet targets a backend PID plus secret key on the fixed direct server. The lab generation and SQL marker are **not** in the packet. Its boolean records local write callback plus cancel socket close without local error | Not proof of server receipt, matching operation, cancellation, termination, ReadyForQuery, or safe reuse; wrong-key test demonstrates an apparently successful local return while SQL remains active |
| `pg_cancel_backend(pid)` | PostgreSQL reports whether it signaled the backend identified by PID, subject to privileges | Not which generation/statement ultimately receives the signal, when it is processed, termination, or safe reuse |
| pg result, `57014`, `query_timeout`, `ReadyForQuery` | Result/error or local timeout is a driver event; 57014 has multiple sources; ReadyForQuery is a protocol state on the worker | No independently authenticated cancellation attribution, absence of late signals, complete multi-statement application operation, or distributed fencing. pg's client-side read timeout can reject before remote execution terminates |
| `pg_stat_activity` observer | Within a controlled direct server, a fresh observer can match server start, database, backend start, PID, random application label, exact tagged SQL and idle state | Visibility is permission/topology dependent and a snapshot is not durable proof across reconnect, failover, pooler reassignment, unseen queued work or delayed third-party cancel |

For a healthy, naturally completed single lab statement with no cancellation, the lab holds the checked-out connection until driver result **and** the separately observed exact marked query and idle session under these assumptions. Only `TERMINATED_CONFIRMED` can then move to `CONNECTION_REUSABLE`; a stale generation or duplicate call cannot release. Cancellation requests and any 57014 instead remain quarantined even when subsequent inactivity is observed; connection loss, observer loss, backend death, and shutdown also retain quarantine. Confirmed natural completion recovers ordinary capacity; cancellation/ambiguous-failure recovery remains **BLOCKED**, not automatic. Dropping a socket or observing a backend disappear is not recovery proof. Aggregate diagnostics report capped operation age, occupancy, quarantine, cancel dispatch state and verification state without IDs, SQL, parameters or credentials. Test-only observations, server labels and SQL markers are not emitted by these diagnostics.

A future smallest plausible integration would replace or extend the adapter with a **single controlled per-read checkout boundary**, not a second uncontrolled pool, and route every Prisma/model statement through it; the verifier and cancellation fence must remain owned until terminal proof and release. Whether this can be implemented without forking/replacing adapter behavior is unresolved. Reimplementing catalogue SQL is an alternative with significant model/SQL equivalence, isolation and security trade-offs. The connection budget must account for all application pools and replicas plus separately capped observers and cancel sockets; in-memory quarantine cannot fence another process after crash. Shutdown needs an externally durable generation/ownership protocol and authoritative independent terminal proof, not restart-based resets. Before any adoption require a reviewed topology, pooler-specific proof, permissions, incident procedures, capacity/exhaustion monitoring, security review and explicit owner approval. A future rollout needs a pre-approved feature flag/rollback to the existing guard without dropping outstanding leases or assuming termination; rollback itself cannot reset unresolved remote work. No such integration or rollout is authorized here.

## Full-schema test diagnosis

See [COLLECTION_FULL_SCHEMA_EVIDENCE.md](COLLECTION_FULL_SCHEMA_EVIDENCE.md) for all 19 failed test names, their original failures and stack traces, full-schema retests, skipped cases and the bounded CI-generated schema recovery method. The complete local pre-final suite passed 287, failed 0, skipped 3; the three review-only audit cases require a separate post-suite fixture installation. Exact final-head results and CI availability must be assessed separately.

## Pooler and governance

No PgBouncer executable, container runtime or local build dependencies (`pkg-config`, autotools, bison/flex and libevent/OpenSSL development headers) are installed. The official upstream release inspected offered a source archive and a Windows binary, not a directly usable Linux binary. This environment's outbound policy does not permit ordinary Debian package hosts. A safe compatible isolated local pooler was not provisioned: **pooler-mediated behavior NOT TESTED**. Direct pg `Pool` reuse is not external transaction/session pooler evidence. Hosted testing remains **BLOCKED** until the owner designates an isolated JATA FOODS environment and authorizes the specific fault scope. No production deployment, migration, configuration change or provider activation occurred. Independent security review remains outstanding.

## Architecture decision record — application compatibility (starting HEAD `3e8fa6a0685987f1285fe5db6f886b0a7d2cf015`)

**Decision: no architecture qualifies for application adoption yet.** Prefer to investigate an ownership-preserving adapter boundary on a single controlled pool (B, with direct-worker A as a reference); retirement C is a containment layer, not a terminal verifier. This is a research direction, not selection or integration approval. If a supported adapter boundary cannot keep every statement checked out through verification, an independently reviewed direct SQL implementation would require proof of catalogue equivalence and a complete resource and deployment design. Passing lab scenarios do not establish any of those requirements.

### Actual lifecycle, with source locations

1. Direct document [`pages/collections/[collection].tsx:16-27`](../pages/collections/%5Bcollection%5D.tsx) and enhanced API [`app/api/collections/[collection]/route.ts:8-21`](../app/api/collections/%5Bcollection%5D/route.ts) call the same bounded read. They have no disconnect listener that cancels database work. The API returns 503 for busy/timeout; the document returns actual 500 for read failures. [`lib/collection-read-boundary.ts:8-29`](../lib/collection-read-boundary.ts) takes the process-local lease, starts the work, and races a nine-second timer; it does **not** cancel the work.
2. [`lib/collection-read-limit.ts:52-94`](../lib/collection-read-limit.ts) admits at most eight process-local entries, marks timeout as termination pending, and quarantines failed or timed-out database-started work. A timely successful read is deleted on `finish(true)` without independent verification; pre-database failure also releases. Duplicate callbacks are fenced by the entry reference and operation ID. Process shutdown loses the ledger; it does not prove remote work ended.
3. [`lib/collection-data-node.ts:10-20`](../lib/collection-data-node.ts) marks database-started before accessing the pool and calls [`lib/services/marketplace-catalogue.ts:53-159`](../lib/services/marketplace-catalogue.ts), whose Prisma `findMany` includes relations and may generate more than one SQL statement. [`lib/collection-db-node.ts:8-18`](../lib/collection-db-node.ts) constructs the separate per-process collection Prisma adapter pool, max 8, connect timeout 1.5s, requested statement timeout 6.5s. [`lib/db.ts:4-14`](../lib/db.ts) also creates the general Prisma adapter with no explicit max; additional `createDbClient` calls exist in separately gated test/sandbox paths.
4. At installed versions `@prisma/adapter-pg` 7.10.1 and `pg` 8.16.3, `node_modules/@prisma/adapter-pg/dist/index.mjs:641-660` uses `this.client.query`. `node_modules/pg-pool/index.js:449-478` checks out and returns/destroys the client **inside the query callback, before invoking the caller callback**. In an interactive transaction, adapter `startTransaction` checks out at `index.mjs:702-730`, and `PgTransaction.commit`/`rollback` calls `client.release()` at `:676-684`; the application has no hook there to keep it until independent verification. pg error delivery can precede ReadyForQuery (`node_modules/pg/lib/client.js:302-323,353-366`), and pg client `query_timeout` can reject locally (`:551-574`). These are version-specific implementation observations, not a stable public adapter contract.
5. Neither request timeout nor disconnect invokes cancellation. Server statement timeout or driver errors may lead to adapter/pool release or destruction, but neither is independently observed as the terminal state of all operation statements by the app. There is no app quarantine recovery endpoint, active cancel dispatch or distributed shutdown fence. Lab cancellation is a separate raw test protocol only.

### Compared alternatives

| Dimension | A: dedicated direct worker | B: Prisma/driver ownership integration | C: retire after cancellation |
|---|---|---|---|
| Exclusive ownership | **PASS only in lab:** holds one checked-out worker for one test statement; a real read needs all statements pinned | **BLOCKED** with current adapter: transaction/client release occurs before observer; a supported adapter change or fork and a multi-statement boundary would be necessary | Local `release(true)` removes a checked-out client from the pg pool, preventing that local client from being reused; this alone says nothing about remote execution |
| Identity / verification | Random lease generation + tagged statement + server start/database/backend start/PID/label and independent activity snapshot; only healthy natural completion is verified under stated direct-server assumptions | Prisma operation, every SQL statement and transaction/connection generations need a reviewed binding plus independent verifier; currently unavailable | Retired generation and pending cancel still need independent terminal proof and durable late-signal fence; backend absence alone is insufficient |
| Cancellation / stale delivery | CancelRequest addresses backend PID/key, not generation/SQL; late delivery and external cancel sources require quarantine | Same PostgreSQL wire limitation remains even if adapter pinning is solved | Old local socket is never reused, but delayed request may still address a live backend or a reused PID/key; socket destruction is not cancel draining or remote termination |
| Capacity / recovery | Two lab reservations, third refused; verified natural completion explicitly frees a slot; cancellation/ambiguous failure consumes it indefinitely | Needs bounded worker/admission/observer budgets and durable cross-process ownership; no verified production recovery today | Lab retains reservation after local retirement, even when the old backend disappears; replacement is allowed only in a different already-free reservation. No canceled-slot recovery proven |
| Runtime / pooler | Direct PostgreSQL only, private pg internals and controlled observer; needs model equivalence, permissions, server identity and shutdown design | Needs an adapter extension or replacement and Prisma compatibility tests; no supported hold-after-transaction hook demonstrated | Depends on direct server ownership and broker behavior; process crash, failover and external pooler can change session semantics |
| Failure / operational complexity | Observer loss, backend loss, unmatched identity or cancel permanently reduce availability; a restart cannot silently reset distributed work | Adapter and query lifecycle changes, all statement paths, connection liveness, supervision and protocol-version support add complexity | Pool removal may occur while SQL still runs remotely. Outages accumulate quarantines; safe recovery and a PID/key reuse fence remain unresolved |
| Rollback | Preserve outstanding ownership and quarantine; revert only routing of new work after an independently verified drain | Feature flag and audited drain with old generation fence; do not return outstanding connections merely because code changes | Do not use pool replacement, timeouts or process restart as proof; preserve a durable ledger and require independent recovery evidence |

All three lack an established solution for arbitrary delayed/in-flight cancel packets and ambiguous remote operation termination. `pg_stat_activity` can be stale, incomplete, permission-limited, or refer to a different server/backend generation; a label is not cryptographically durable. Server-side timeouts limit a single statement under normal server operation but are not a complete-operation or network/failover proof. **Pooler compatibility NOT TESTED** for every candidate. A cancellation request can be sent and the original connection can be closed, while the underlying SQL remains active; neither event establishes termination.

### Connection-budget calculation (conditional, not an approved limit)

The explicit collection pool contributes at most 8 worker sockets per process. The general adapter in `lib/db.ts` has no explicit max; installed pg-pool defaults to 10 (`node_modules/pg-pool/index.js:89`), **per pool instance**, not globally. With exactly one general instance and one collection pool, the illustrative direct persistent-client upper bound is `R × (10 + 8) + A`, where `R` counts all processes/replicas including rolling overlap and `A` covers administrative, monitoring, migration, other modules/clients, and reserved database connections. Actual `R`, `A`, multiple independently instantiated clients, proxy limits and database `max_connections` are unknown, so **the real combined budget is BLOCKED**.

For illustration only, replacing the existing 8 collection clients with W=8 exclusive workers and V=1 separately controlled observer gives `R × (10 + 8 + 1) + A = 19R + A` persistent sessions, plus up to `8R` simultaneous transient CancelRequest startup sockets; if added instead of replacing, it is `R × (10 + 8 + 8 + 1) + A = 27R + A`, plus up to `8R` cancel sockets. The startup sockets are not necessarily persistent `pg_stat_activity` sessions but must be budgeted for network/server admission. Retired-but-remote-active sessions and connections during acquisition/teardown must remain counted in the same worker reservation until proven terminal; local pool counts alone can undercount them. Restart/crash overlap requires an external durable ledger or separate reserved headroom. Actual pooler budgets must separately cover frontend clients, server-side backend pools, admin connections, pool mode and reserved capacity; direct sums cannot be assumed to apply. These examples are not a proposed production configuration.

### Retirement and delayed-cancellation experiment

The disposable lab's explicit `retireConnection` uses pg `release(true)` only to remove the local client. It **never returns** the associated reservation and is not automatic application recovery. A test delays packet writing, lets the old SQL finish, retires the local client, observes that backend disappear, starts a different-backend operation in the only remaining free reservation, then allows the old packet write. A second test retires while the old query is independently observed still active, starts another backend, and confirms the old reservation remains quarantined. A shutdown test retires a worker with an unsent cancel still pending; shutdown closes local sockets while retaining the quarantine ledger. These are bounded loopback fault injections, not proof the request was delivered or a server acknowledgment. They do not recreate actual PID reuse or a PID/key collision; the identity mismatch case is synthetic. The one slot that recovers in these tests does so **only** when its own marked operation has independently been observed idle and explicitly released. Retired/canceled capacity remains blocked even after backend disappearance.

### Evidence and approvals

Starting-head complete-schema local results were 291 passed, 3 deliberately deferred and 3 separately passed; see [full-schema evidence](COLLECTION_FULL_SCHEMA_EVIDENCE.md) and PR #30 for exact-head result references. Current increment exact-head test commands and results are recorded in the PR evidence after the final commit; local diagnostics live under `diagnostics/` and are not committed. Real screen reader remains **NOT TESTED**. A genuine Prisma schema-engine download may be blocked locally; an override-enabled build is not validation. No hosted tests, migrations, deployment or application integration are authorized here. Before any integration, the owner must approve the architecture, full connection budget, a specifically designated isolated hosting topology and fault scope; independent qualified security review remains mandatory.

## Prisma ownership-preserving boundary experiment (2026-11-29)

**Decision: KEEP WORKING; production integration NO.** This increment does not modify either collection route, Prisma bootstrap, database settings or application reads. `scripts/labs/prisma-owned-boundary.ts` and its tests are isolated, URL-gated experiments. The URL and integration flag are not proof of disposability. Never direct them at a persistent or shared database. ESLint restricts app imports; that is a guardrail, not a security boundary.

### What was built and what the terminal record means

The lab reserves before acquisition, refuses the third lease immediately, and uses a max-two external `pg.Pool` plus exactly one independently connected observer. Each acquired, exclusively held worker has a random generation, `application_name`, PID, backend-start, postmaster-start and database. Only the lab's fixed controlled Prisma transaction can run: a generated model read followed by a marked slow statement; no caller-provided SQL or cancel request is accepted. The tested PrismaPg 7.10.1 external-pool extension accepts a `Pool`, but the lab uses a version-dependent JavaScript proxy, not a documented supported hold-after-release hook. It intercepts adapter query, checkout and virtual `release`; the real checked-out pg worker remains owned. It fences all further intercepted adapter sends, disconnects Prisma, then executes a distinct generation-tagged barrier. One independent observer matches the full recorded session tuple, exact barrier and idle state. Only that **matching idle barrier observation followed by explicit same-generation release** restores that successful reservation. The barrier, not Prisma promise settlement by itself, is the independently inspected marker. Terminal records expose operation/generation, session identity, barrier, phase, verified/unverified execution, local cancellation policy, unknown external delayed-cancel risk and locally held/released/retired connection state.

This evidence is conditional on the controlled direct-server assumptions: no out-of-band or previously sent cancel packet for that session, no alternate send path, stable trustworthy session identity and activity visibility, and no proxy, failover, or pooler remapping. The lab cannot establish the absence of external delayed cancellation; its `externalDelayedCancellation: unknown` explicitly exposes that limitation. Its conditional successful release is **not** the strict production terminal contract when that risk cannot be ruled out. The proxy forwards other properties and relies on the particular adapter's observed call paths; it is not a hardened driver security boundary or a general Prisma integration. Product relations, every application SQL path, transaction isolation, query concurrency and adapter upgrades are not proven. An operation-scoped, supported adapter API with complete send fencing, real cancel accounting and authoritative identity would be required.

The lab sends **no** cancellation. Caller wait timeout/disconnect does not cancel PostgreSQL and does not restore a slot. Unsuccessful Prisma execution, external cancellation, lost worker, uncertain setup or observer failure quarantines permanently. Explicit `retire` removes a local broken/quarantined connection while retaining its reservation, and a different, already-free reservation may create a replacement; retirement/absence is not execution proof. Stale generation, duplicate release/retire, callbacks after a newer lease, and observation/close races cannot intentionally free the old reservation. Shutdown rejects new work, destroys setup/active local workers and observer, waits for local setup and pool close, and leaves reservations quarantined; the observed active-work shutdown test is not a proof of bounded shutdown under every network or driver failure, nor proof remote work ended. No ledger persists across process death.

### A–D comparison and specific risks

| Design | Ownership and recovery | Cancellation, availability and operational limits | Readiness |
|---|---|---|---|
| A. Dedicated direct pg worker | One exclusive connection for the lab's single statement; independent same-session natural terminal observation and explicit generation-fenced release. Full catalogue SQL equivalence remains to be built. | Existing cancel lab always quarantines canceled/ambiguous slots; two worker slots plus one observer, at most two transient cancel sockets. | **PASS isolated direct lab; BLOCKED application.** |
| B. Prisma adapter ownership integration | New proxy experiment pins a real Prisma transaction through virtual release, a barrier and independent observation; only conditional natural success recovers. The supported external-pool constructor alone does not provide an ownership hold hook. | External cancel is unaccounted for; unsupported proxy, Prisma versions, all generated statements and lifecycle must be reviewed and proven. | **PASS limited controlled experiment; BLOCKED production.** |
| C. Cancellation-resistant retirement and replacement | Local destruction prevents reuse of that local client, but old capacity stays quarantined; replacement uses only another already-free reservation. | Closing a socket can leave SQL remotely active; delayed packets and PID/key reuse may affect another session. Replacement of the *same* reservation requires proof not obtained. | **BLOCKED canceled-slot recovery.** |
| D. Non-cancellable bounded execution | No cancel packet is created by the lab; disconnect abandons the response while ownership remains held. Healthy exact barrier observation plus explicit release recovers a slot under the lab assumptions. | Slow work can occupy both slots, a third is refused; statement timeout is per statement, not an end-to-end deadline. Loss, DB outage, server termination, observer loss and shutdown can leave permanent quarantines. Unknown external cancel or network/failover invalidates unconditional safety. | **PASS scoped local cases; BLOCKED availability and production safety.** |

An additional deliberately unsafe isolated counterexample (`lib/cancel-late-hazard.integration.test.ts`) holds a valid cancel packet for A before writing, observes A become idle, starts B on the **same backend**, transmits the old packet and observes B reject with PostgreSQL 57014. Thus a delay after a prematurely released lease can cancel newer work. This is not evidence that socket close acknowledges delivery, nor a demonstration of actual PID/key reuse. Other direct-lab identity collisions are synthetic; actual backend PID/key reuse, external-cancel attribution, authoritative drain of arbitrary delayed packets, pooler behavior and cross-process durable fencing remain **NOT TESTED / BLOCKED**. A matching backend disappearance, local error, elapsed timeout, or process restart is insufficient. The adapter's external-cancel test exercises `pg_cancel_backend`, not a tracked lab CancelRequest; it quarantines.

### Resource envelope and migration gate

For the experiment, maximum concurrent local workers is 2 and observer connections 1; no lab cancel sockets. Test harnesses use additional separate observer connections and a temporary HTTP server. A locally retired worker can still represent a remotely active backend, so retain its reservation in the budget, even if pg-pool no longer counts the socket. Connection creation, server execution, and verification timeouts only bound tested components; retries, remote work and shutdown are not thereby proven bounded. Observer loss stops acquisition and verification. Exhaustion fails closed, deliberately trading availability for safety.

Production arithmetic remains the earlier conditional `18R + A` baseline with exactly one max-10 general pool and one max-8 collection pool; a replacement W=8, V=1 non-cancellable design would be `19R + A` persistent connections, **not** a fact about deployment. Parallel coexistence would be `27R + A`; cancellation-capable alternatives add up to `8R` concurrent transient startup sockets, and retired remote sessions, rolling overlap, crash/restart overlap, administrative/migration/monitoring traffic and provider reservations must be counted without double-counting already reserved slots. More general clients, serverless scaling or pooler frontend/backend multiplication invalidate these examples. **BLOCKED:** actual concurrent/maximum instances including autoscale and rolling deploys, number of general clients, provider direct and pooler quotas/mode, reserved/admin/migration/monitor connections, serverless limits, observer privileges and headroom are not supplied. Owner must provide verified topology and limits before a deployment-wide budget is approved.

A concrete, not authorized migration plan: (1) owner approves supported architecture, budget, failure model and version compatibility; security and database reviewers approve identity, cancellation and least-privilege observer; (2) establish a durable shared ledger/fence and separately budget old and new pools during coexistence, including remote retired work; (3) prove all catalogue statements and transaction semantics with a supported implementation and non-production representative direct/pooler fault tests; (4) gate only new requests by a feature flag, instrument admission, state, age, refusal, observer health, verified releases, retired and quarantined counts, shutdown progress and connection utilization without sensitive SQL/keys; alert on saturation and ambiguity; (5) stop admission and drain/independently verify old work before switching or rolling back, preserving unresolved generations and their reservations across process shutdown. Do not reset quarantine or assume restart proves termination. Owner must designate an isolated representative non-production environment and approve the fault scope; none is currently authorized. Independent security review remains outstanding. No production migration, hosting activation or integration has been performed.

### Local evidence for this increment

Disposable PostgreSQL 16.16, direct loopback, complete CI-generated 47-table schema SHA-256 `2c0eee50ef95471c42f888d9d3e4fe761bf3da088c117167fc610e866bfd77ac`. Focused tests: 35/35 (24 direct-worker, seven Prisma proxy, one actual stale-cancel counterexample, and three application termination/timeout cases). Complete local suite: 302 passed, 3 audit cases deferred, 0 failed; the three audit cases passed separately after installing the review-only guard on the same disposable database. Real same-backend delayed cancel and real backend termination are distinct from synthetic identity collision. Healthy second-slot recovery after retirement is not recovery of the quarantined slot.

Typecheck and lint pass (one pre-existing ESLint config warning); npm high/critical audit passes. Genuine `prisma validate` **FAIL / BLOCKED locally**: schema-engine download TLS EOF. An isolated exact tracked-source build with `PRISMA_SCHEMA_ENGINE_BINARY=/bin/true` succeeds, but this is **not validation**. The clean build excludes preserved unrelated untracked historical routes. Local Debian 12 / Chromium 158.0.8127.0 smoke passes desktop/tablet/mobile, local proxy and stream faults, no-JS true HTTP 500, keyboard and automated axe checks; no real screen reader was used. This local smoke does not establish representative hosting. CI metadata and artifact/log inspection must be reported separately for the final pushed SHA; successful status alone does not prove artifact contents.

## Authoritative termination and durable ledger investigation

**Feasibility conclusion: 2 — a supported architecture may exist, but evidence needed to establish the complete guarantee is unavailable.** No architecture is accepted, no application integration is performed, and the current timely-Prisma-success release remains a known strict-contract failure. This investigation adds disposable-only tests and a deliberately incomplete coordination fixture, not a production pool, database migration, recovery endpoint, or security boundary.

### PostgreSQL events are not interchangeable

The distinctions below use PostgreSQL 16's [wire protocol and cancellation documentation](https://www.postgresql.org/docs/16/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS), [activity monitoring documentation](https://www.postgresql.org/docs/16/monitoring-stats.html), and the local disposable tests. Results are conditional on the directly connected server, correct role/visibility and controlled test actors; they do not prove production, failover or pooler behavior.

| Event or evidence | What it establishes | What it does **not** establish |
|---|---|---|
| 1. Cancel requested by client | Local intent; possibly a queued or unsent packet. | Delivery, server receipt, execution ending, or cancellation of the intended operation. |
| 2. Socket write/close or `pg_cancel_backend` true | Local write/dispatch observation, or that server-side signaling was initiated in that controlled case. | PostgreSQL's separate CancelRequest connection sends no direct success acknowledgment; neither proves operation-specific delivery. |
| 3. Server receives valid cancel | Protocol targets matching PID/key and then-current query; it may have no effect if no query is running. | Sender cannot directly distinguish accepted vs ignored delivery; there is no operation-generation field on the wire. |
| 4. Exact statement stops | In the controlled cancel test, the worker received `57014` and a separate observer saw the matched backend cease that marked statement. | Attribution when other cancel sources/timeouts exist; complete multi-statement operation, transaction closure or absence of later cancel packets. |
| 5. Transaction ends/rolls back | In the new explicit-transaction test, canceled SQL gave `57014`, the session was `idle in transaction (aborted)`, a subsequent SQL command failed `25P02`, and explicit `ROLLBACK` produced idle/no `xact_start`. | Cancellation does not itself produce an application-level receipt proving all future work and packets are fenced. **PostgreSQL 16 cleared `xact_start` on abort before explicit ROLLBACK**; null alone is not proof the session is clean. The initial exploratory assertion expecting non-null failed; it was corrected to the observed behavior and strengthened with `25P02`. |
| 6. Backend session ends | A verified observation of the exact backend generation disappearing can support a narrow session-lifecycle conclusion. PostgreSQL documents rollback of open transactions after termination, subject to when it notices a disconnect. | Local socket destruction does not mean the server noticed closure yet. Disappearance alone is not proof of original operation, lack of unobserved side effects, absence of delayed cancellation, or correct server identity; PID can be reused. |
| 7. No future effect from the old connection/cancel | Requires enforced prevention of future sends by old workers **and** proof that all cancel sources/packets cannot target later work. | A process-local flag, CAS ledger, elapsed time, `release(true)` or backend PID absence cannot establish this. Real PID/key reuse was **NOT TESTED**. |
| 8. Reservation releasable | Only an exact-generation terminal proof plus independently trustworthy identity/observer and a proven no-future-send/no-delayed-cancel fence can authorize the specified reuse/retirement transition. | Statement result, timer, process death, transaction rollback, cancel dispatch or server activity absence alone are insufficient. Ambiguous reservations remain quarantined. |

A new independent-observer test also shows that `pg_stat_activity` values read inside one observer transaction remain cached: after the worker finished, that observer still reported the prior `active` state until `pg_stat_clear_snapshot()`. PostgreSQL documents this consistency behavior and role-dependent visibility; current activity is distinct from lagging cumulative statistics. An observer can be wrong due to its own snapshot, insufficient permission, wrong server/failover, truncated query text or connectivity. The local test uses fresh autocommit observations except when intentionally demonstrating snapshot caching. The server termination and network-drop cases in the prior direct lab do not establish reliable remote termination under a real provider/network failure.

### A new cross-process ledger experiment — useful CAS, not durable execution fencing

`lib/durable-ledger-lab.integration.test.ts` starts separate Node processes using `scripts/labs/durable-ledger-child.mjs`, an exact-loopback, disposable-only CLI. A unique test schema contains exactly eight logical rows, created and dropped by the harness; no production table/migration is created. Row updates atomically claim only `FREE`, quarantine only the matching active generation, and release only a matching `CONFIRMED` generation with a matching test evidence marker. The fixture has **no transition out of QUARANTINED**. A test deadline is deliberately already expired and is never used for release. The test database user is privileged: any actor with SQL access can forge or alter this ledger; `CONFIRMED` evidence is written by the trusted test harness, not a secured independent verifier. The strings in evidence do not authenticate truth, and merely storing a transaction ID/marker cannot prove no future messages. This fixture is not a supported production system and cannot be imported as an application library.

New hypotheses/results on direct disposable PostgreSQL:

1. Four independent child processes raced for one logical reservation; one atomic claim succeeded. A fresh process could not claim it after its stored deadline expired; matching quarantine remained occupied. All eight could be quarantined and new claims were refused, including repeated attempts. **PASS for this database row/CAS mechanism only.**
2. Under a controlled no-lab-cancel assumption, a worker committed a marked transaction, kept the connection, sent a generation-specific barrier, and an independent fresh observer matched PID, backend start, server start, database, label, idle state and null `xact_start`. The trusted harness recorded that conditional evidence; matching confirmation/release let a new generation claim the same logical row. An old generation's later release did not modify the new active row while independently observed SQL ran. **PASS conditional natural-completion test; not quarantine recovery or proof against external delayed cancels.**
3. Terminating the independent observer before verification left a completed operation without confirmation; release was refused, and its row was quarantined. **PASS local observer-loss case.** Full server outage during verification, replicas, lost/ambiguous ledger commits, storage durability/failover and real network partition are **NOT TESTED**.
4. A real child process claimed a slot, paused, had its expired generation quarantined by another process, then resumed and sent a marked SQL statement. An independent observer actually saw that stale statement active. **FAIL for execution fencing:** the durable row and expiry alone did not stop the side effect. Killing that process and launching a fresh claimant did not clear the quarantined row. This demonstrates local process-death persistence of the row, not a PostgreSQL-server restart/failover durability test or proof that the killed operation remotely ended.

The prior delayed-cancel experiment remains the relevant real protocol counterexample: after A's natural completion an intentionally held cancel for A canceled B on the same backend. Existing experiments also cover held versus locally destroyed workers, independent healthy replacement in a different reservation, dropped/wrong-key packets, cancellation racing natural completion, backend termination, stale callbacks and observer failure. Socket close is not delivery acknowledgment, and no actual PID/key reuse was reproduced. The required universal condition that A's delayed cancellation cannot affect B is therefore **BLOCKED**, not a pass based on retirement or this ledger.

### Defensible release contract and capacity trade-off

Before an exact original generation can leave quarantine, an independently trusted authority would have to bind **all** of: operation ID and its complete statement set; physical/direct connection and session generation; database and server incarnation, PID **plus** backend start and label; transaction identifier if assigned and its committed/rolled-back state; authoritative original-operation terminal evidence; every cancel producer and outstanding/possibly delayed packet; no future sends by old workers; observer identity, fresh snapshot, privilege and confidence; and the decision whether the original connection is reusable or locally retired. A compare-and-swap must check the same slot/generation and evidence atomically, and stale callbacks cannot affect newer generations. Missing evidence means continued quarantine. The prototype has no authenticated way to establish those prerequisites; its confirmed test state is **only** a conditional natural-success exercise. There is **no demonstrated release of quarantined capacity**.

The existing app limit is 8 process-local reservations, and the collection pg pool is configured `max: 8` per instance; this does not prove a fleet or whole-process connection bound. One ambiguous quarantine leaves at most seven free reservations, all eight leave zero, and repeated ambiguity can permanently exhaust admission. The existing API refuses excess work with 503 busy; the no-JS document retains true HTTP 500 and retry guidance, not fabricated stock. A replacement must consume a different free reservation and count any retired-but-remotely-active connection; it cannot recover the old slot. The old dedicated direct lab has two worker connections, one observer and at most two transient cancel sockets **per lab instance**, with additional harness clients; the new ledger bounds eight logical rows, not physical connections or SQL sends. In its race at most four child claim clients plus the harness client were deliberately launched; this is a test setup, not a fleet limit. No timeout establishes a universal SQL or remote execution duration.

**Fleet budget BLOCKED:** instance/preview count, scaling and deployment overlap, independently instantiated Prisma pools, actual direct/pooler/Neon endpoint and quotas, background jobs, observers, migrations, admin connections and provider headroom remain unverified. The code's general pg default max 10 is per pool, not a verified production pool count; formulas and evidence checklist are in [ADR 0001](adr/0001-collection-supported-ownership.md). A database-backed durable ledger might coordinate logical admission if all participants obey it, but the stale-send counterexample proves it cannot by itself constrain physical work or enforce side-effect fencing. Use a separately enforced execution gate or continue investigating supported alternatives; do not assume leases or database row locks solve this.

### Integration, approvals and evidence boundaries

Both `pages/collections/[collection].tsx` and `app/api/collections/[collection]/route.ts` still reach `loadCollection` and Prisma `findMany`; the adapter returns connections before external verification. The proxy remains unsupported and prohibited from integration. A documented direct-pg checkout may coexist with other Prisma reads only after reviewed catalogue equivalence, enforced ownership and cancellation fencing, durable coordination, lifecycle/shutdown/rollback design and a verified combined budget. Without these, no production architecture is accepted. Owner approval of architecture, budget, operations and a specifically designated isolated representative environment with fault scope/stop conditions is required; independent security review remains outstanding. No hosting fault test, production migration, deployment, provider activation or live customer operation was performed.

### Validation of this increment

- **PASS local:** six new focused tests covering transaction abort, observer snapshot caching, CAS races, stale sends, process loss and observer termination; complete disposable PostgreSQL 16.16 47-table suite **309 passed, 0 failed, 3 audit cases deferred**, then **3 audit guard tests passed** separately. After that full run, only the child-test failure cleanup was hardened; all six new focused tests were rerun. The full suite reran the existing 24 direct lab cases, delayed-cancel, generation/capacity and Prisma ownership tests. The temporary schema was initialized from previously verified CI-generated SQL SHA-256 `2c0eee50ef95471c42f888d9d3e4fe761bf3da088c117167fc610e866bfd77ac`.
- **PASS local:** typecheck, lint with one existing ESLint warning, high/critical dependency audit, and clean tracked-source build with `PRISMA_SCHEMA_ENGINE_BINARY=/bin/true`. Genuine local Prisma validation **FAIL/BLOCKED** because the schema-engine download returned TLS EOF; the override build is not validation.
- **PASS local:** headless Chromium 158.0.8127.0 on Debian 12 marketplace smoke including browser navigation, no-JS true 500, keyboard and automated axe; screen reader **NOT TESTED**. Clean build excludes preserved unrelated historical untracked routes. Hosted and pooler behavior **NOT TESTED/BLOCKED**. Exact-head CI metadata and actual artifact/log inspection status are recorded separately in the PR evidence comment.

## Transaction-scoped execution fence investigation (2026-11-29, starting HEAD `1143a5f9`)

### Hypothesis

A durable per-slot/per-generation record alone is convention, not enforcement: the section above proves a quarantined generation can still send SQL. The candidate tested here adds a **server-enforced boundary**: `claim(slot, generation)` runs inside the same transaction as the protected work, **UPDATEs** the slot row (taking PostgreSQL's row lock), and stamps `pg_current_xact_id()`. `revoke()` and `admit()` must touch the same row, so neither can *commit* while any earlier claimed transaction is still open; the protected table has `FORCE ROW LEVEL SECURITY` with a policy calling `holds(slot)`, so every protected statement is refused outside the claimed transaction. A row lock was **not** assumed to be sufficient — each guarantee below is a separate experiment.

### Exact semantics established on disposable direct PostgreSQL 16.16

- **The enforcement is the transaction-scoped row lock, not the recorded stamp.** While a claim is live its `UPDATE` is uncommitted and other sessions see `holder_xid = NULL` (MVCC-vs-lock distinction, probes 26/29/30). After commit the stamp is history, not a lock. No external observer — superuser or otherwise — can read a *pending* claim from the slot table; a liveness view built on that row is therefore impossible and was removed. Liveness must come from waiting on the lock, not from inspecting state.
- **Revocation request ≠ revocation.** `revoke()` waits on the holder's `transactionid` exclusive lock and stays blocked after the holder commits; only after the revocation's own `COMMIT` do the slot become `REVOKED` and a fresh `claim()` fail `42501`. Assertions therefore separate "requested", "blocked by lock", "function returned" and "committed".
- **Reassignment waits and loses.** `admit()` takes `FOR UPDATE` first so it queues behind a live claim; on release it re-checks state and refuses (`42501`) rather than replacing a generation that just committed. A new generation only proceeds after an explicit committed `revoke()` then `admit()`.
- **Abort/rollback releases the stamp** (transaction-scoped, by design). An aborted transaction cannot have executed durable protected work, so this is a documented boundary, not a hole; the guarantee is *at most one committed protected transaction per generation*, not "the generation is single-use even if it never committed".
- **Bypass refused by PostgreSQL, not the API:** across processes the run role gets `42501` on `INSERT`/`TRUNCATE` of the protected table, zero-row results on `UPDATE`/`SELECT`, cannot read `slot`, cannot `EXECUTE` `revoke`/`admit`, and `COPY` is refused `0A000`. A second connection, a second transaction, a new process with the same credentials and a stale generation all fail the same way.
- **Direct SQL limitation (accepted):** an unclaimed blind `UPDATE` from the run role is a silent zero-row no-op under RLS, and stays a no-op even with a serializable role default — PostgreSQL has no BEFORE-STATEMENT generation guard for a writable table. Read-only statements outside a claim are likewise not generation-fenced (they return zero rows, not an error). The fence guarantees *no stale protected write or authorization can commit*, not that every bare statement raises.
- **Process death and observer death are safe:** killing a paused holder makes the server roll the transaction back, releases the lock, and a revocation can then commit; the generation still cannot be reused. Losing the observing connection leaves the slot `REVOKED`/unclaimed. A normal `CHECKPOINT` preserves committed ownership.
- **Capacity/deadlock:** eight concurrent distinct-slot claimed transactions all succeed in milliseconds; slot indices outside 0–7 are refused. Two transactions claiming slots in opposite order deadlock, PostgreSQL detects it, exactly one is aborted (`40P01`), and both rows are left unheld — capacity failure never leaves a half-owned slot.

### Revocation, reassignment and availability cost

Ordered states are: *revocation requested* → *blocked by the holder's row lock* → *function returned but uncommitted* → *committed revocation* → *old transaction ended (commit or rollback)* → *new generation admitted* → *new first protected statement*. Only the committed revocation and the ended old transaction make reassignment safe. A lease deadline or app-side timeout is **not** a revocation: no timeout releases ownership, so a permanently paused worker blocks revocation and reassignment **indefinitely**. The availability mitigation is bounded *refusal* (`lock_timeout` gives `55P03` and an aborted session, retryable after the holder ends), not silent recovery — safety is never traded for availability. The existing eight process-local reservations stay the documented local bound; no fleet-wide bound is claimed.

### Cancellation and pooling remain separate, unresolved hazards

The known counterexample still stands: a delayed PostgreSQL CancelRequest for generation A canceled generation B after B reused A's backend. The fence cannot fix that, and passing the fence is **not** evidence that a backend is safe to reuse. Until the old transaction **and** the old session are conclusively terminated (or the backend is retired, never pooled), cancellation recovery stays **BLOCKED**. A pooler in transaction mode could move statements across backends and is therefore incompatible with this fence; pooler behavior is **NOT TESTED** and would need explicit authorization and a verified endpoint.

### Prisma/adapter boundary

An interactive `prisma.$transaction` with the installed `@prisma/adapter-pg` keeps one backend (`pg_backend_pid()` stable) and runs the claim plus subsequent raw statements in the same transaction at the role's server-side isolation. But the transaction boundary is only advisory at the application layer: after the callback returns, the adapter releases and reuses the connection, and a later `$queryRaw`/`$executeRaw` runs outside any claim (observed: a blind `UPDATE` still "succeeds" as a zero-row no-op). Nothing in the documented Prisma API lets the application *prove* the connection cannot interleave with unclaimed statements, and Prisma's generated model reads cannot be pinned to the claimed transaction. Application integration is therefore **BLOCKED** unless a single controlled checkout plus a stored-procedure/protected entry point (and a separately bounded worker pool) is reviewed — no adapter hooks, monkey patches or second uncontrolled pool are acceptable.

### Final matrix (disposable direct PostgreSQL 16.16, test roles, isolated schemas)

| Requirement | Status | Evidence |
| --- | --- | --- |
| Authorization obtained before first protected SQL | **PASS** | `claim()` runs first; protected `INSERT`/`SELECT` succeed inside, `42501`/0 rows outside |
| Lock held for the complete operation | **PASS** | Revocation/claim waiters stay blocked until the holder's `COMMIT` |
| Revocation blocks stale execution | **PASS** | After committed revoke, paused/resumed stale worker's `INSERT` is `42501` |
| Reassignment waits for old ownership to end | **PASS** | `admit()` queues behind holder, then refuses (`42501`) on live generation |
| Second-connection bypass prevention | **PASS** | Second tx/process/connection on same credentials: `42501` |
| Direct SQL bypass prevention | **PASS (writes)** / **BLOCKED (bare reads/no-op writes)** | `42501`/0 rows/`0A000`; blind no-op `UPDATE` and unclaimed reads are not errors |
| Cross-process serialization | **PASS** | 4 processes, 1 slot: exactly one claim+commit, three `42501` |
| Process-death behavior | **PASS** | SIGKILL of holder rolls back, releases lock, revocation then commits, generation unusable |
| Observer-failure behavior | **PASS** | Observer disconnect leaves `REVOKED`/unclaimed, no premature ownership |
| Delayed-cancellation safety | **BLOCKED** | Prior CancelRequest counterexample unfixed; no backend-reuse proof |
| Safe capacity recovery | **PASS (bounded refusal)** | `lock_timeout` → `55P03`; no timeout releases ownership |
| Local resource bounds | **PASS** | Eight reservations / eight slots, ninth refused; local only |
| Fleet-wide resource bounds | **BLOCKED** | Deployment topology, pooler and Neon limits unverified |
| Prisma compatibility | **BLOCKED** | Interactive tx pins one backend, but reads can't be fenced and pooled statements run unclaimed |
| Pooler behavior | **NOT TESTED** | Requires authorization and a verified endpoint |
| Application integration | **NOT INTEGRATED** | Research only; no production code, role, grant or migration changed |
| Independent security review | **OUTSTANDING** | Required before any integration |

**Feasibility conclusion:** PostgreSQL *can* prevent a stale generation from executing a protected write or obtaining authorization after a newer generation becomes eligible, using a transaction-scoped row lock plus forced RLS and server-side privileges — every write/authorization bypass attempted was refused by the server. It cannot detect a blind zero-row statement, cannot fence cancellation or pooled backends, and cannot be held from Prisma's documented API. The candidate is therefore **accepted for the narrow write/authorization invariant only**, and rejected as a complete replacement for fail-closed quarantine: quarantine must remain until the cancellation hazard is resolved.

### Tests added

`lib/db-fence-lab.integration.test.ts` (9 deterministic cases: serialization, ordered claim/reassignment queue, privilege bypass matrix, cross-process bypass, process death + successor, observer death, aborted transaction, stale-send regression, no-claim bypass), `lib/db-fence-abandonment.integration.test.ts` (8 cases: control counterexample vs fence, pending-claim invisibility, bounded `lock_timeout`, lost response, committed retry, checkpoint durability/single-use, eight-slot capacity + deadlock, four-process contention), `lib/db-fence-prisma-boundary.integration.test.ts` (1 case: documented adapter boundary). Fixture: `scripts/labs/db-fence-fixture.sql`; harness: `scripts/labs/db-fence-child.mjs`. All are gated on `JATA_FOODS_INTEGRATION=1` with an exact disposable URL and never run against a remote database.

## Database-enforced read authorization and complete protected access (2026-11-29, starting HEAD `caf88c7`)

### The gap this closes

The previous increment proved the write fence but recorded an honest limitation: a bare `SELECT` outside a claim returned **0 rows with SQLSTATE 00000**, indistinguishable from "no data". Three root causes were confirmed experimentally on disposable PostgreSQL 16.16:

1. **A row filter cannot raise.** A `FORCE ROW LEVEL SECURITY` policy is evaluated per row; when the caller's snapshot contains no matching row the expression is never evaluated, so no error is possible. An RLS policy that calls a raising function still returned 0 rows for both an empty table and a populated one.
2. **The workload role can set custom GUCs.** `set_config('jata.fence_slot','0',false)` was **allowed**, so any transaction-local setting is forgeable and can never be the authorization check. Only the holder's transaction identity (`pg_current_xact_id()`, compared to the stored `xid8`) is unspoofable.
3. **A leftover route existed.** The base fixture's `guard_read()` kept PostgreSQL's implicit `PUBLIC` EXECUTE, so revoking it from the workload role alone left a silent-read path open. It is now revoked from both.

### Design under test

`scripts/labs/db-fence-read-guard.sql` layers on the proven fixture without modifying it. The workload role loses **every** direct privilege on the protected table and gains only `SECURITY DEFINER` entry points whose first statement asserts generation ownership:

```
assert_holds(slot)  -> RAISE 42501 unless state='ACTIVE' AND holder_xid = pg_current_xact_id()
read_secret(slot)   -> assert_holds, then SELECT base table
write_secret(...)   -> assert_holds, then INSERT ... ON CONFLICT
v_read_secret       -> view over read_secret()  (fails, never filters)
```

The comparison uses the caller's own transaction identity, so a GUC, a label, a clock value or a forged generation string cannot satisfy it. The base fixture stays byte-for-byte intact as the regression gate; direct table access is removed only in the hardening layer.

### Unauthorized-read behavior (SQLSTATE evidence, workload role)

| Path | Before hardening | After hardening |
| --- | --- | --- |
| `SELECT` from base table | **0 rows, 00000** | `42501` permission denied for table |
| `INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` | `42501` / **0 rows** / 0 rows / `42501` | `42501` permission denied |
| `COPY (SELECT …) TO STDOUT` | 0 rows | `42501` permission denied |
| `INSERT … RETURNING`, writable CTE | `42501` (RLS) | `42501` permission denied |
| `read_secret()` / `write_secret()` | 0 rows / write allowed | `42501` fence: slot not authorized |
| `v_read_secret` | 0 rows | `42501` fence: slot not authorized |
| `guard_read()` (base fixture) | **0 rows** | `42501` permission denied for function |
| direct partition table | **0 rows** | `42501` permission denied |
| materialized view copy | **leaked committed rows** | not creatable by the role; none granted |

Every unauthorized read is now an explicit `42501`. No tested route returns an authorization-filtered empty result. Authorized reads of an *empty* table still succeed with 0 rows — the assertion runs before the row scan, so "authorized and empty" remains distinguishable from "not authorized".

### Direct-table access restriction, privilege model and bootstrapping

The workload role has `USAGE` on the schema only: no `SELECT/INSERT/UPDATE/DELETE/TRUNCATE`, no `CREATE` (so it cannot install shadowing objects or its own definer functions), no `EXECUTE` on `revoke()`/`admit()`, and no privilege on `slot`. `PUBLIC` privileges are revoked. **Bootstrap consequence:** without direct access, `CREATE MATERIALIZED VIEW … AS SELECT` and `REFRESH MATERIALIZED VIEW` cannot be performed by the workload role, so any materialization must be an owner-side operation performed under a claim. This is the intended restriction, not a regression.

A **materialized view is a hazard class in its own right**: it copies committed rows and escapes RLS entirely (observed: 5 protected rows readable with no claim). The hardening prevents the role from creating one; nothing in PostgreSQL prevents an owner from doing so, which is why owner-role bypasses are listed separately below.

### Spoofing and bypass results

- **Forged GUC**: setting `jata.fence_slot=3` succeeds and changes nothing — `read_secret(3)` still returns `42501`.
- **Forged generation**: a random 32-hex string fails the `claim()` predicate with `42501`; no error is distinguishable from a truly stale generation.
- **Temp-table shadowing**: a temp table named `secret_value` does not satisfy the definer reader; `SECURITY DEFINER … SET search_path = pg_catalog, <schema>` pins resolution to real objects.
- **search_path hijack**: with `search_path = pg_temp, public`, the schema-qualified call still fails `42501`. Unqualified calls resolve to the caller's shadow — a caller bug, never an authorization bypass, and schema qualification is a documented integration requirement.
- **Second connection / second transaction / new OS process with the same credentials**: all refused `42501`. A claim from another transaction blocks on the holder's row lock and is bounded with `lock_timeout` → `55P03`.
- **Connection reuse after commit**: the same backend with no claim is refused `42501`.
- **Savepoint rollback**: the claim taken before the savepoint survives `ROLLBACK TO SAVEPOINT`; a full `ROLLBACK` ends the authorization. No authorization survives a rolled-back transaction.
- **Administrative/owner bypass (documented, not prevented):** a superuser, a `BYPASSRLS` role, the object owner acting as itself, `row_security=off` for a role with the needed privileges, or an owner-created materialized view all bypass this model. RLS and function-level assertions do not protect against a database superuser or the schema owner.

### Concurrency, revocation and isolation semantics

- **Revocation waits for live authorized readers.** While a reader holds a claim, `revoke()` is *requested* but blocked; the slot still advertises the same `ACTIVE` generation and the reader keeps working. After the holder commits, `revoke()` returns but the slot is unchanged until the revocation transaction **commits**; only then does every subsequent read fail `42501`. Requested ≠ blocked ≠ returned ≠ committed.
- **Concurrent readers within one generation**: a second claim from another transaction is refused (blocked on the row lock, bounded by `lock_timeout` → `55P03`, or `42501` once the generation is spent). Sharing one generation across transactions is therefore **not permitted**, and the refusal is explicit.
- **Isolation levels**: authorized reads succeed at `READ COMMITTED`, `REPEATABLE READ` and `SERIALIZABLE`. A row committed by another writer after the claim is visible at `READ COMMITTED` and snapshot-hidden at `REPEATABLE READ`/`SERIALIZABLE` (observed 2 vs 1 rows). That is legitimate MVCC visibility, not an authorization difference — authorization is identical at every level, and the post-commit refusal is identical too.
- **Statement failure semantics**: a failed statement aborts its transaction, so a follow-up reports `25P02`; the durable answer for an unauthorized connection, after rollback, is `42501`. Tests assert after rollback for this reason.
- **Generation single-use**: `holder_xid` persists after commit, so one generation authorizes at most one committed transaction for reads as well as writes. A successor requires a committed `revoke()` then `admit()`.

### Capacity and availability implications

Eight process-local reservations remain the proven local bound; eight slots exist and slot indices outside 0–7 are refused. A long-lived read transaction keeps its slot's row lock for its whole duration, so a revocation or reassignment waits for it **indefinitely** — the availability cost is unbounded wait, mitigated only by bounded *refusal* (`lock_timeout`), never by releasing ownership. Revocation under contention, repeated stale attempts from fresh connections, and deadlock recovery were all exercised: no attempt consumed capacity and no refusal left half-owned state.

### Prisma compatibility (decisive findings)

Using only documented Prisma 7.10.1 APIs and the installed `@prisma/adapter-pg`:

- An interactive `$transaction` with the claim inside it **does** pin one backend: `pg_backend_pid()` is stable across raw statements, and the transaction runs at the role's server-side isolation.
- **With `max: 1`** a concurrent outer query cannot obtain a backend and fails with a pool connection timeout. That is a pool-size accident, not a guarantee.
- **With `max: 8`** (matching the application's collection bound) a second checkout **does** get a *different* backend while the claim transaction is open. The work escapes the claimed transaction entirely; only the database's `42501` stops it.
- Generated model queries emit their own static SQL against a table and **cannot** be routed through `read_secret()`. A hardened deployment therefore cannot use Prisma model reads for protected data at all.
- Prisma wraps raw-SQL failures as `P2010`; the real SQLSTATE is nested at `meta.driverAdapterError.cause.code` and must be unwrapped by application code that wants to distinguish "refused" from "empty".

**Prisma compatibility: BLOCKED.** The database boundary holds, but the application boundary cannot preserve it: no documented Prisma API routes a generated model read through a claimed transaction, and the adapter pool will hand out unclaimed backends. Integration would require a separate bounded worker pool that performs every protected read through the controlled functions, plus an SQL/model equivalence review — and no adapter hook, monkey patch or second uncontrolled pool is acceptable.

### Known cancellation limitation (unchanged)

Nothing here addresses delayed cancellation. The earlier counterexample stands: a CancelRequest associated with operation A canceled operation B after backend reuse. Transaction rollback is not proof that a delayed cancel cannot arrive; a PID or transaction ID is not complete operation identity; and successful read authorization is **not** evidence that a connection is safe to reuse. Delayed-cancellation safety remains **BLOCKED**, and a quarantined reservation must not be released on ledger or fence state alone.

### Explicit application integration decision

**NOT INTEGRATED — and not integrable on current evidence.** The database candidate now provides complete protected read/write authorization under the tested workload-role model, but application integration remains blocked by the Prisma boundary, the pooler question and the cancellation hazard. No application bootstrap, collection route, Prisma configuration, production schema, migration, deployment or provider was touched. All findings are scoped to PostgreSQL 16.16, disposable local direct connections, one isolated schema and one least-privilege workload role; they do not generalise to other versions, topologies, poolers or deployment configurations.

### Required acceptance matrix

| Acceptance area | Result |
| --- | --- |
| Existing write-fence regression | **PASS** (17/17 unchanged, fixture untouched) |
| Bare SELECT authorization | **PASS** (`42501`, no silent zero rows) |
| Claimed SELECT authorization | **PASS** |
| Stale-generation read rejection | **PASS** |
| Second-connection read rejection | **PASS** |
| New-process read rejection | **PASS** |
| View/function authorization | **PASS** (view raises; leftover `guard_read` revoked) |
| Forged-context prevention | **PASS** (GUC, generation string, temp shadow, search_path) |
| Direct SQL bypass prevention | **PASS** under the tested workload role; owner/superuser bypass documented |
| Revocation waits for authorized work | **PASS** |
| Reassignment after committed revocation | **PASS** |
| Process-death behavior | **PASS** |
| Deadlock recovery | **PASS** |
| Local capacity bound | **PASS** (8 slots) |
| Fleet-wide capacity | **BLOCKED** |
| Delayed-cancellation safety | **BLOCKED** |
| Prisma compatibility | **BLOCKED** (wide pool escapes the claim; model reads cannot route) |
| Pooler behavior | **NOT TESTED** |
| Complete-schema suite | **PASS** (312 passed, 25 skipped) |
| CI raw log/artifact inspection | **NOT TESTED** if the receiver returns EOF |
| Application integration | **NOT INTEGRATED** |
| Independent security review | **OUTSTANDING** |

**Feasibility conclusion:** complete protected read *and* write authorization **is** achievable with PostgreSQL alone under this model — direct privileges removed, one asserting entry point per operation, authorization bound to the caller's transaction identity. It is **not** achievable while the application must read through Prisma's generated model API, and it does nothing for delayed cancellation. The candidate is accepted as a complete database-level authorization mechanism for the tested role and schema, and rejected as an application integration path.

## Operation-specific cancellation terminal proof and backend reuse safety (2026-11-29, starting HEAD `e388dc9`)

### Scope separation (these are four different proofs)

| Proof | Status |
| --- | --- |
| Authorization (read + write) | **PASS** — previous section, unchanged |
| Cancellation request/delivery/terminal distinction | **PASS** — this section |
| Backend termination verification | **PASS (server-observed absence)** — this section |
| Safe backend reuse | **BLOCKED / NOT EXPRESSIBLE** — this section proves the negative |

One never substitutes for another. Read authorization does not prove cancellation safety; a rolled-back transaction does not prove a delayed cancel cannot arrive; a verified termination does not make a backend reusable.

### The actual protocol, from PostgreSQL 16.16 source (`REL_16_16`)

Read directly from `src/backend/postmaster/postmaster.c` and `src/backend/tcop/postgres.c`:

- **CancelRequest is 16 bytes: length, code `80877102`, backend PID, 32-bit cancel key.** There is no operation, statement, generation or transaction field. `processCancelRequest()` therefore cannot attribute a request to an operation — it can only match the *backend*.
- **The postmaster sends no reply**, regardless of outcome. On a match it calls `signal_child(bp->pid, SIGINT)`; on a wrong key it logs `wrong key in cancel request`; on no match it logs `PID ... did not match any process`. All three are server-log facts the client never sees.
- **The cancel key is generated once per backend** from `pg_strong_random()` when the backend is forked, stored in `MyCancelKey`, and sent to the client in `BackendKeyData` at startup. It is **not rotated per transaction or per operation**, so it names the session, never the work.
- **The key is not readable by SQL.** No client-visible catalog exposes it; `pg_backend_cancel_key` does not exist.
- **Delivery is a race with statement boundaries.** `StatementCancelHandler()` sets `InterruptPending`/`QueryCancelPending` and wakes the latch. If the backend is genuinely idle in the command-read loop, the comment at `postgres.c` is explicit — *"Query cancel is supposed to be a no-op when there is no query in progress"* — and `QueryCancelPending` is cleared, so the signal is discarded. If the cancel lands after the backend has read the next command but before it starts executing it, the deferred flag cancels **that** command instead.
- **`57014` (`query_canceled`) is shared** by `statement_timeout`, `lock_timeout`, `idle_in_transaction_timeout`, user cancellation and recovery conflict. The client cannot tell them apart from the SQLSTATE.

### What the client library can and cannot know

`node-postgres` `client.query()` rejects with `57014` when its own statement is interrupted, and resolves normally when the cancel missed. There is **no callback, notification or protocol message** for "cancel delivered", "cancel accepted", "cancel ignored" or "cancel expired". A closed cancel socket proves only that the TCP conversation ended.

### Measured state distinction (direct disposable PostgreSQL 16.16)

| Experiment | Observation |
| --- | --- |
| Cancel sent while backend idle in `ClientRead`, then next command | **5/5 next command completed** — the deferred cancel was discarded |
| Cancel sent immediately after the statement is dispatched | **3/3 `57014`** — it hit the later statement |
| Cancel for operation A, delivered while B runs on the same backend | **B interrupted `57014`** — the cross-operation defect, reproduced deterministically |
| Cancel aimed at backend X while Y runs | **Y completed** — no cross-backend effect |
| Reconnect after close | new backend, new PID, **different key** (40/40 connect cycles, no `(pid,key)` repeat observed) |
| Stale cancel for a terminated backend | postmaster finds no match; a fresh session is unaffected |
| `statement_timeout` alone vs cancel | both `57014` — indistinguishable to the client |
| Application role against another role's backend | `pg_terminate_backend` → `42501`; needs `pg_signal_backend`/superuser |

The idle-vs-dispatch contrast is the core finding: safety depends on **whether the delayed signal is consumed while idle**, which is a scheduling race, not an acknowledgment. A pool that hands the socket to new work before the cancel is written loses that race by construction — and the client cannot detect that it lost.

### Operation identity, backend identity and generation identity

Kept strictly separate in `scripts/labs/db-cancel-ledger.sql`:

- **operation_id** — immutable 32-hex, unique per unit of work.
- **generation** — the authorization generation from the fence experiment; fencing continues to protect authorization and does **not** create protocol-level cancellation identity.
- **backend identity** — `(backend_pid, backend_start)` where `backend_start` is the only server-sourced component; the client-reported `backend_key` is recorded but never trusted alone. PID alone is never identity (the OS recycles it).
- **cancellation attempt / delivery / terminal verification** — three separate columns, never one "CANCELLED" boolean.

### State machine (enforced by trigger, not convention)

`CREATED → ADMITTED → EXECUTING → {COMPLETED, INTERRUPTED, FAILED, CANCEL_REQUESTED, ABANDONED, QUARANTINED}` with:

- `CANCEL_REQUESTED → CANCEL_DELIVERY_UNKNOWN | QUARANTINED`
- `INTERRUPTED → TRANSACTION_ABORTED | QUARANTINED`
- `QUARANTINED → RETIRED` **only** with server-observed termination evidence
- `ABANDONED`, `RETIRED`, `REUSE_ELIGIBLE` terminal

Guards proven by test:
1. **No path from `CANCEL_REQUESTED` or `CANCEL_DELIVERY_UNKNOWN` to `REUSE_ELIGIBLE`.** The transition itself raises `23514`.
2. **Any dispatched cancel blocks reuse permanently**, whatever the operation's own outcome — including `COMPLETED`. A cancel issued for A can still be in flight after A completes.
3. **`RETIRED` requires evidence** matching a server-observed termination fact; a client assertion like `'client says it is fine'` is rejected `23514`.
4. **`QUARANTINED` requires a reason**, and there is **no time-based transition anywhere**: ageing records ten years changes nothing.
5. **`backend_reusable()` has no clearing counterpart** and returns false for any backend with recorded exposure or any non-`REUSE_ELIGIBLE` operation.

### The exposure model had to be per-backend, not per-operation

An early version counted cancellations per operation. That is wrong in the exact case that matters: when B is interrupted by A's cancel, **B's own counter stays 0**. The ledger therefore gains `backend_exposure(backend_pid, backend_start, source_operation_id)` — permanent for the life of the backend, with `record_exposure()` and **no delete or clear function**. This distinction is the difference between a ledger that looks safe and one that is safe.

### Containment architectures evaluated

- **A — Permanent quarantine.** Backends that carried any dispatched cancel never return to the pool. Cost: bounded slot loss (eight reservations become zero after eight ambiguous operations). Fail-closed: new work is refused rather than evicting quarantined capacity. Restart does not clear the exposure for the *old* backend, and the ledger is the only thing that remembers it.
- **B — Backend retirement.** Closing the client socket does not terminate the backend. Observed: the socket closes while the backend keeps its cancel key until it exits. Retirement is a *ledger* action, valid only together with C.
- **C — Termination and verification.** `pg_terminate_backend(pid)` returned true, the worker observed `57P01`, and an **independent session** confirmed the PID absent from `pg_stat_activity` (0 ms in this lab). This is the only path that ends the exposure. It is *not* an operation-specific acknowledgment — it verifies a **backend**, and a stale cancel whose packet is already in flight can still reach that backend before it exits. Termination therefore enables *retirement*, never *reuse*.
- **D — Dedicated backend per protected operation.** This does reduce cross-operation exposure, at the cost of one connection per operation — which conflicts with the eight-reservation local bound and the measured pool behaviour. It is not adopted.
- **E — Protocol or driver-level isolation.** No driver can create an acknowledgment PostgreSQL does not send. A proxy that owns cancels could in principle serialize them, but it is new infrastructure with its own failure modes; no evidence justifies it here.
- **F — No safe reuse guarantee.** **This is the conclusion.**

### Feasibility conclusion — OPTION 2: SAFE REUSE NOT PROVEN, PERMANENT RETIREMENT REQUIRED

PostgreSQL's cancellation protocol **fundamentally lacks the operation-specific acknowledgment** required to prove safe reuse:

1. The request carries only `(pid, key)` — no operation identity — so it cannot be attributed.
2. The server sends **no reply** for any outcome, so delivery and terminal effect are unobservable.
3. The key is **per-backend and never rotated**, so it names the session, not the work.
4. Delivery is a **race with statement boundaries**; an idle backend discards it (observed 5/5), but a cancel landing just after dispatch cancels the *later* statement (observed 3/3).
5. A stale cancel arriving after termination is discarded only because the postmaster no longer knows the PID — which is not an acknowledgment and not durable across rapid PID reuse.

No client-side sequence of observations can close this gap. Fabricating a "CANCELLED — verified" state would be exactly the false acknowledgment this directive forbids.

**Safe containment model:** after any dispatched cancellation, the backend is quarantined permanently and then retired through *verified termination* (Architecture C) by a privileged operator path. Reuse is only legal for a backend with **no** dispatched cancel and a single `REUSE_ELIGIBLE` operation. Quarantine is never cleared by time, ledger state, generation, PID observation or restart.

**Capacity implications:** each ambiguous cancellation permanently costs one of the eight local reservations. Eight ambiguous operations exhaust local capacity; the ninth is refused fail-closed (verified). Recovery requires retiring the affected backends and opening **new sessions**, which get fresh keys and fresh `backend_start` values.

### Process death, restart and Prisma

- **Process death** ends that client's sessions server-side and the server rolls back; it does **not** prove that a cancel already dispatched by that process cannot arrive later, and the ledger must survive the worker (it does — it is in the database, not memory).
- **Restart** gives new backends with new keys. It clears nothing about the *old* backend's exposure; that is why the exposure record lives in the database.
- **Prisma**: unchanged and still **BLOCKED** (previous section). `@prisma/adapter-pg` exposes no way to observe or control cancel delivery, and the pool hands sockets to new work independently of any cancellation accounting.

### Evidence matrix

| Acceptance area | Result |
| --- | --- |
| Cancellation request/delivery distinction | **PASS** |
| Operation-specific cancellation identity | **FAIL** (protocol carries none) — proven, not merely blocked |
| Cancellation terminal-state model | **PASS** (enforced transitions) |
| Delayed cancellation experiment | **PASS** (defect reproduced deterministically) |
| Natural completion race | **PASS** |
| Cancellation/completion race | **PASS** |
| Cancellation against later operation | **PASS** (hazard demonstrated) |
| Stale-generation cancellation | **PASS** (no authority over a newer generation) |
| Backend retirement evidence | **PASS** (ledger requires verified termination) |
| Backend termination verification | **PASS** (independent `pg_stat_activity` absence) |
| Safe backend reuse | **BLOCKED** (no proof exists — OPTION 2) |
| Quarantine preservation | **PASS** |
| Capacity exhaustion fail-closed | **PASS** (8 exhausted, 9th refused, ageing changes nothing) |
| Process death and restart | **PASS** |
| Database read authorization regression | **PASS** (8/8) |
| Database write fence regression | **PASS** (17/17 unchanged) |
| Prisma integration | **BLOCKED** |
| Pooler behavior | **NOT TESTED** |
| Production integration | **NOT INTEGRATED** |
| Independent security review | **OUTSTANDING** |

All results are scoped to PostgreSQL 16.16, direct loopback connections, a disposable database and the tested roles. They do not generalise to other versions, poolers, proxy topologies or managed-service cancellation behaviour.

## Collection execution architecture redesign (2026-11-29, starting HEAD `d2cb6f9`)

### The pivot: stop cancelling

The previous section proved that PostgreSQL cannot acknowledge cancellation delivery, so a delayed CancelRequest can land on a later command. That conclusion is about **cancellation**. It does not force cancellation to remain in the design.

The decisive measurement for this increment is a contrast between two ways of stopping long work:

| Mechanism | Who owns the deadline | Terminal behaviour on the same backend |
| --- | --- | --- |
| Client `CancelRequest` | a separate socket, unacknowledged | can land on the **next** command (proved earlier) |
| Server `statement_timeout` | the backend's own timer | ends at **615–620 ms** with no client packet; no residue on the next statement |
| `pg` `query_timeout` | the client library only | caller sees a timeout while the **statement keeps running** server-side |

Measured on disposable PostgreSQL 16.16: after a server-armed `statement_timeout` fired, the next statement on the same backend succeeded in **3/3** trials; an abandoned query (no timer at all) ran to natural completion in **810–812 ms** and the connection stayed usable; a `query_timeout` expiry left the statement running and the session reported `active` afterwards.

So the architecture avoids the hazard rather than containing it: **no protected operation ever sends a cancellation.** A caller that runs out of patience abandons its result; the database reaches its own deadline; the connection is returned only after that boundary is observed from an independent session.

### Alternatives evaluated

| Option | Assessment |
| --- | --- |
| **A — dedicated connection per operation** | Necessary but not sufficient alone. It prevents cross-operation *ownership* confusion but not a stale cancel on a reused socket. Adopted as the ownership substrate inside C. |
| **B — isolated worker process per operation** | Does **not** provide the boundary it appears to. Measured: after `SIGKILL` of a worker, its backend kept running for **~4.7 s** until the server noticed the closed socket; a second worker could start during that window. Process death ends a *session* eventually, not a *query* immediately. Not adopted as the safety mechanism. |
| **C — non-cancellable operation with abandonment** | **Selected.** No cancel is ever sent, so there is no delivery to be late. Combined with A's exclusive ownership and server-side observation. |
| **D — database-side execution boundary** | Adopted *inside* C for authorization and tenant scoping (the asserting functions), but it does not by itself solve lifecycle: the transaction still belongs to a session that must be observed. |
| **E — driver/proxy isolation** | Rejected: no driver can invent an acknowledgment the server does not send, and a proxy owning cancels is new infrastructure with unproven failure modes. |

**Selected design: C over A and D.** One exclusively owned backend per protected operation, a server-armed `statement_timeout` as the only deadline, caller abandonment that never touches the socket, and a server-observed terminal before the connection returns to service.

### Lifecycle (enforced in `lib/collection-executor-node.ts`)

`CREATED → ADMITTED → OWNED → EXECUTING → {TERMINAL_VERIFIED | CALLER_ABANDONED | RETIRED}`

| Transition | Authoritative event | Evidence | Releases capacity | Permits reuse |
| --- | --- | --- | --- | --- |
| `CREATED→ADMITTED` | reservation granted | local counter | no | no |
| `ADMITTED→OWNED` | connection checked out | `pg_backend_pid()` matches client `processID` | no | no |
| `OWNED→EXECUTING` | claim committed to the transaction | `claim_tenant()` returned | no | no |
| `EXECUTING→CALLER_ABANDONED` | caller stopped waiting | wall clock only — **not** server evidence | no | no |
| `→TERMINAL_VERIFIED` | backend observed `state = idle` **and** `backend_xid IS NULL` by a **separate** connection | server fact | yes | yes |
| `→RETIRED` | terminal never observed within the ceiling | absence of evidence | yes | **no** (connection closed, executor poisoned) |

`CALLER_ABANDONED` has **no** path to `TERMINAL_VERIFIED` except through the observed server terminal — a caller timeout is never itself terminal. Illegal transitions throw `IllegalTransition`, so the failure is loud rather than a silently wrong audit record.

### Ownership and cancellation semantics

- Ownership is exclusive by construction: a checked-out `Client` sits in an `inUse` set and cannot be handed to another operation.
- The claim and the protected work share **one transaction** on that one backend (`claim_tenant` → `read_tenant`/`write_tenant` → COMMIT), so authorization cannot drift from the work.
- No `CancelRequest` is ever sent. `query_timeout` is deliberately **not** configured, because it would abandon the caller while leaving the statement running — the exact discrepancy that makes session state unobservable.
- If the server terminal is not observed, the connection is closed and the executor refuses further work rather than guessing.

### Abandonment and recovery

When a caller gives up, the executor **drains** the abandoned work: it ends either naturally or with `57014` from the server-side timeout. Only then does it `COMMIT` (natural completion) or `ROLLBACK` (timeout), returning the session to `idle` so the terminal is observable.

A measured subtlety: a process killed **before COMMIT** leaves *no trace in the slot row* — PostgreSQL rolls the claim back and `holder_xid` returns to NULL, so the same generation is legitimately re-claimable. That is correct recovery but invisible in the protected data, so a durable journal (`exec_record`) is written on a separate connection outside the protected transaction. `recover()` closes only attempts whose backend is **provably gone** from `pg_stat_activity`; an attempt whose backend is still alive is left alone.

### Tenant isolation

`claim_tenant(slot, generation, tenant)` binds the tenant durably on the slot row, and `read_tenant`/`write_tenant` derive the tenant **from that row**, not from any caller-supplied setting. Measured: forging `app.tenant_id` to another tenant changed nothing; a second tenant's claim on a slot bound to another tenant is refused `42501`; direct table access is refused at the privilege layer (`42501 permission denied`), so tenant scoping cannot be bypassed by raw SQL.

### Capacity model

| Quantity | Value |
| --- | --- |
| Protected operations per executor instance | **4** in the lab (configurable; the application's existing local bound is 8) |
| Connections per executor | exactly `capacity`, opened once at `start()`, one per operation |
| Exhaustion behaviour | **refused immediately** (`ExecutorCapacityExhausted`), never queued |
| Cancellation-exposed capacity | **zero loss** — no cancel is ever sent, so no backend is burned |
| Recovery after a crash | connection closed and replaced only when the terminal was unobservable |
| Fleet capacity | **BLOCKED** — instance count, deployment overlap and provider connection limits unverified |

This is the central operational improvement over the previous increment: permanent backend retirement is no longer the normal cost of a slow caller, because there is nothing to retire.

### Prisma compatibility (unchanged verdict)

Prisma remains **BLOCKED** for protected reads, and nothing here changes that: a generated model query emits its own SQL against a Prisma-managed table, cannot be routed through `read_tenant()`, and the adapter's pool hands out backends independently of any cancellation accounting (measured earlier at `max: 8`). The executor is a **separate, bounded boundary** for protected collection reads; ordinary application queries keep using Prisma. That separation is technically sound — it is two pools with disjoint purposes, not a second uncontrolled pool — but it is **not integrated**, and the additional connection budget it requires is a real cost that must be reviewed before any adoption.

### Failure modes

- **Capacity exhausted** → refuse, fail closed; the caller sees a busy outcome, never a fabricated result.
- **Caller abandons** → work continues to the server deadline, then the connection returns to service.
- **Server terminal unobservable** → connection closed, executor refuses further work.
- **Worker/process killed** → the backend survives until the server notices; the journal records the attempt and `recover()` closes it only once the backend is gone.
- **Database outage** → executor is unusable; no fallback path was implemented or claimed.

### Acceptance matrix

| Acceptance area | Result |
| --- | --- |
| Architecture feasibility | **PASS** (Option C over A and D, measured) |
| Exclusive operation ownership | **PASS** |
| Cross-operation cancellation isolation | **PASS** — no cancel is ever sent, so none can land elsewhere |
| Delayed cancellation containment | **PASS** (by avoidance; the hazard itself remains unsolvable) |
| Caller abandonment handling | **PASS** |
| Worker failure containment | **PASS** with the measured caveat that a killed worker's backend outlives the process |
| Backend retirement | **PASS** (only on unobservable terminal) |
| Safe resource recovery | **PASS** |
| Finite capacity | **PASS** (local only) |
| Capacity exhaustion fail-closed | **PASS** |
| Tenant isolation | **PASS** |
| Prisma compatibility | **BLOCKED** |
| Database read authorization | **PASS** (8/8 unchanged) |
| Database write fence | **PASS** (17/17 unchanged) |
| Complete regression suite | **PASS** (331 passed / 25 skipped / 0 failed) |
| Exact-head CI | **PASS** (see PR comment) |
| Pooler behavior | **NOT TESTED** |
| Production integration | **NOT INTEGRATED** |
| Independent security review | **OUTSTANDING** |

**Conclusion: Option C — safe execution is possible without cancellation, but Prisma cannot carry it.** The architecture proves operation isolation, exclusive ownership, safe abandonment, finite fail-closed capacity and tenant isolation on a disposable direct connection. It does **not** prove a production topology, a pooler path, or any Prisma-compatible way to run protected model reads, and the additional connection budget is unapproved.

## Generation non-reuse, executor holder identity and terminal verification (2026-11-29, starting HEAD `f15e5ae`)

The previous section ended with an explicit defect: a committed claim could be presented again by another process using the same generation string. This increment closes that, and in doing so found two further defects that would have made the executor unsafe in ways the tests were not designed to catch.

### The original replay defect, and its root cause

The generation was a **bare string compared against the slot row**. Three consequences, all measured (probe 54):

| Attack | Result before |
| --- | --- |
| Same generation admitted on **two different slots** | **ADMITTED ON BOTH** |
| Consumed generation replayed after revoke + re-admit | **CLAIMED** |
| Cross-process replay of a committed claim | **CLAIMED** |

Root cause: generation identity was not durable. Nothing recorded that a generation had ever been *used*, so "never reuse" rested on application discipline — exactly what the directive forbids.

### Generation allocation and one-time consumption

Replaced with a database-enforced lifecycle:

- **Monotonic allocation** from `exec_generation_seq` (`lpad(nextval(...), 20, '0')`). Never reused within a database lifetime.
- **One durable row per generation** (`exec_generation`, PK on `generation`), `CHECK (state IN ('ADMITTED','CONSUMED','REVOKED'))`.
- **One admitted generation per slot**, enforced by a partial unique index — not by a procedural check.
- **`ADMITTED → CONSUMED` happens inside the claim's own UPDATE**, so the statement that authorizes also consumes. A replay arrives with `state = 'CONSUMED'` and matches nothing.
- **The workload role cannot mint authority**: `allocate_generation()` and `admit_generation()` are not granted to it. Measured: both refuse `42501`. Direct INSERT into `exec_generation` also refuses `42501`; a duplicate generation is rejected `23505` by the primary key.

Measured after the change: replayed consumed generation from another connection → `42501`; old generation after revoke + fresh admission → `42501`; cross-tenant presentation → `42501`; direct `UPDATE exec_generation` → `42501`.

**Invariant:** a generation may be admitted at most once, and once consumed it can never acquire or recover ownership. A replacement worker must be given a *new* generation through `admit_generation`; it cannot inherit authority by knowing the previous one.

### Holder identity: what is authoritative

| Value | Role |
| --- | --- |
| `generation` | **authoritative** — durable, one-time, database-allocated |
| `holder_xid` (`pg_current_xact_id()`) | **authoritative** — bound to the *actual transaction*, unforgeable |
| `slot.holder_epoch` | **authoritative** — bumped on every admission, so a stale claim cannot commit against a new one |
| `bound_pid` | descriptive — a recycled pid proves nothing |
| `operation_id` | descriptive — a label, never an authorization |
| backend `(pid, backend_start)` | evidence for terminal verification only |

Process ids are explicitly **not** identity. A pid is recorded, but nothing authorizes on it.

Measured (probe 64): a revocation **blocks** on the live claim's row lock (a non-granted lock was observed), the live holder stays authorized while it waits, the revoke completes only after the holder commits, and afterwards the old holder — which still has an open connection and still knows the generation — is refused `42501`. **A stale worker cannot resume.**

### Terminal verification: the original condition was unsound

The previous reuse condition was `state = 'idle' AND backend_xid IS NULL`. Two independent measurements show that is not sufficient:

1. **An open read-only transaction reports `idle` with `backend_xid` NULL.** Measured across BEGIN, BEGIN+SELECT, and a write transaction: only the write case had a non-NULL `backend_xid`. `xact_start IS NOT NULL` is the fact that separates "no transaction" from "idle inside one", and it is now required.
2. **It can be satisfied by absence of evidence.** A role without `pg_monitor` still sees other sessions' `pg_stat_activity` *row*, but every restricted column is `NULL`. Measured: a plain role reads `{"state": null, "xact_null": true}` — so `state='idle'` is false, but `xact_start IS NULL` is **true**, and any condition that ORs or defaults on that can read "finished" for a backend it cannot see. The verifier therefore returns an explicit **`visible`** flag and refuses to report a terminal without it.

The verifier is a dedicated `INHERIT` role that inherits **only** `pg_monitor`, owns no protected object, and owns the verification function. The workload role cannot execute it (`42501`). Getting this right required three measured corrections: the fixture owner is `NOINHERIT` so a grant to it is inert; PostgreSQL 16 recorded `inherit_option = false` despite `WITH INHERIT TRUE`; and `SET ROLE` is illegal inside a `SECURITY DEFINER` function.

**What is still not proven:** the observation is a point-in-time fact, and the observer sees `idle / xact_start IS NULL` only **1–3 ms after** the executing client's COMMIT returns. The window is small but real, and no atomic release protocol exists. What makes this safe in practice is that reuse requires a **new generation claimed in a new transaction** — a late claim would have to win a claim against a generation that is already `CONSUMED`. **Atomic release remains BLOCKED**; the practical safety comes from generation consumption, not from the snapshot.

### Server-armed timeout: the deadline cannot be trusted to the workload

Measured (probes 54b–58, 62):

| Question | Measured answer |
| --- | --- |
| Can the workload disable its own deadline? | **Yes** — `SET statement_timeout = 0` succeeds |
| Does an enclosing `set_config` govern a nested statement? | **No** |
| Does `REVOKE SET ON PARAMETER statement_timeout` help? | **No** — ACL empty, `SET`/`set_config`/`RESET` all still allowed |
| Does an `ALTER ROLE` default hold? | **No** — a client startup option overrides it |
| Does an inflated deadline look armed? | Yes, to a naive read |

The database **cannot** stop a login role from arming its own deadline to zero. What it can do — and now does — is refuse to execute protected work unless a bounded deadline is already armed: `require_deadline()` rejects absent, zero, and above-ceiling values (`42501`), and it is called **at claim time**, so an operation with no deadline cannot even acquire authority. Measured: no deadline → `42501`; 250 ms → `57014`; 60 000 ms → `42501`; 0 → `42501`; 800 ms with 1200 ms of work → `57014` and the next statement reusable.

**Limitation, stated plainly:** this is a policy gate, not a guarantee. A workload that arms a deadline, passes the gate, and then re-arms to zero *inside its own work* would escape. Closing that fully needs a role-level guarantee the server does not provide, or a separate connection the workload cannot configure.

### Worker death and orphaned backends

Retained from the previous increment and re-confirmed: `SIGKILL` of a worker left its backend **running ~4.7 s** until the server noticed the closed socket, and a second worker claimed during that window because a pre-COMMIT claim leaves **no trace** in the slot row (PostgreSQL rolls it back). This is why the durable `exec_record` journal exists and why `recover()` closes an attempt only when its backend is **provably gone** from `pg_stat_activity`.

### Capacity accounting

Four protected operations per executor instance; exactly `capacity` connections, one per operation; exhaustion refused immediately. New in this increment: the release path takes a **release gate**, so `stop()` freezes releases and drains in-flight operations instead of closing connections under a running verification; and a stopped executor now reports `ExecutorRetired` rather than looking "at capacity" through an empty free list. A refused claim is fail-closed — the transaction is aborted (`25P02`) and must be restarted, which the executor does.

### The CI `P2034` failure: a real defect, found and fixed

Investigation of the intermittent `delivery-assignment` failure found a **genuine classifier bug**, not flakiness:

- Measured: a real serialization failure (`40001`) raised by a raw statement inside a `Serializable` `$transaction` arrives as **`P2010`** with the SQLSTATE at **`meta.driverAdapterError`** (via `cause.originalCode` or `originalCode`).
- The classifier only inspected `error.cause`, so it returned **`false`** for that shape — the retry branch never ran, and a retryable conflict surfaced as a hard failure.
- The existing unit tests passed because they only used hand-built `P2034` and top-level `DriverAdapterError` errors.

The classifier now also reads `meta.driverAdapterError`, still narrowly limited to `40001`/`40P01` (a `23505` in the same wrapper is still not retried). A deterministic regression test pins the measured shape. `delivery-assignment` passes **46/46** three times.

The retry itself remains within the existing behaviour: whole transaction retried, internal retries left at 3, no increase. **UNRESOLVED detail:** my contention probe (`zz-retry`) conflicted on every attempt, so I verified the *classification* against real errors but did not observe a `createDeliveryJob` retry that ultimately succeeded under forced `40001`. Claiming otherwise would be wrong.

### Prisma separation

Prisma remains responsible for ordinary queries; the executor owns protected reads through its own bounded interface. No generated model query was routed through `read_tenant`, no adapter internals were patched, no second uncontrolled pool was added. The minimum future contract is `execute(tenantId, generation, slot, work, schema)` with a `query` handle — and it is **not wired into production**. Prisma integration stays **BLOCKED**.

### Acceptance matrix

| Area | Result |
| --- | --- |
| Generation uniqueness (monotonic allocator, PK) | **PASS** |
| One-time generation consumption | **PASS** |
| Cross-process replay rejection | **PASS** |
| Stale worker rejection | **PASS** |
| Holder identity binding (`xid8` + epoch) | **PASS** |
| Single-backend ownership | **PASS** |
| Atomic admission | **PASS** |
| Atomic release | **BLOCKED** (1–3 ms observation window; safety comes from consumption, not the snapshot) |
| Terminal verification race safety | **PASS in practice / BLOCKED atomically** |
| Server-armed timeout fires correctly | **PASS** |
| Workload cannot disable timeout | **PASS at the claim gate / not proven inside the workload** |
| Caller abandonment | **PASS** |
| Worker-death recovery | **PASS** (backend outlives process; journal + observation only) |
| Orphaned backend containment | **PASS** |
| Tenant isolation | **PASS** |
| Capacity exhaustion | **PASS** |
| Capacity double-release prevention | **PASS** (release gate) |
| Read authorization regression | **PASS** (8/8) |
| Write fence regression | **PASS** (17/17) |
| Delivery-assignment `P2034` | **PASS** (classifier defect fixed; end-to-end retry success not observed) |
| Prisma model integration | **BLOCKED** |
| Fleet capacity | **BLOCKED** |
| Pooler behavior | **NOT TESTED** |
| Production integration | **NOT INTEGRATED** |
| Independent security review | **OUTSTANDING** |

## Increment 25 — deadline enforcement, atomic release and retry proof

Start commit `83f3f12`. Everything below is measured on disposable PostgreSQL 16.16
(`postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci`), one isolated schema, direct
connections, one least-privilege workload role, one verifier role.

### 1. The deadline boundary, stated exactly

Earlier increments recorded "workload cannot disable the timeout" as a *claim gate*
result. This increment tested the boundary adversarially, from inside the workload.

| Attack | Measured result |
| --- | --- |
| `set_config('statement_timeout','0')` inside the running statement, then `pg_sleep(1500)` at a 350 ms ceiling | **`57014`** — the armed timer survives |
| `set_config('statement_timeout','999999ms', true)` inside the running statement | **`57014`** |
| plpgsql `EXCEPTION WHEN others` swallowing the `57014`, then more work | **`57014`** — the statement cannot resume |
| `SET LOCAL statement_timeout = 0` then `SET LOCAL = 300` in one transaction | **`57014`** |
| Tampering in an **earlier, separate statement**, then `pg_sleep` in a later one | **RAN** — the deadline is defeated |

The honest conclusion: `statement_timeout` is a **per-statement in-flight deadline**,
not a workload-proof operation budget. A workload that can run one cheap statement
before its expensive one can clear the ceiling for later statements on that backend
(a GUC is session state, and `ALTER ROLE`/`REVOKE SET` cannot make it unforgeable —
measured previously). PostgreSQL cannot enforce an operation-wide deadline against
a workload that owns the session.

Therefore the containment is not "the deadline is enforced"; it is **"capacity is
never released because a deadline elapsed"**. The release decision never looks at
elapsed time, at client state, or at `pg_stat_activity` idleness. It looks only at
evidence the *server itself* produced (below). A backend whose deadline fired is
**quarantined and retired**, never returned to service.

### 2. Terminal evidence is in-band, and unforgeable by SQL

The `ReadyForQuery` message (`Z`, 0x5a) carries the backend's own transaction status
byte: `I` (no transaction block), `T` (in one), `E` (in a failed one). Measured:
`SELECT`→`I`, `BEGIN`→`T`, `COMMIT`/`ROLLBACK`→`I`, after `57014`→`E`, next command in
an aborted transaction→`25P02`+`E`.

This matters for three reasons:

1. It is produced by the server at the protocol layer, so a workload **cannot forge
   it from SQL** — unlike a `SELECT 'I'` probe table, a custom GUC, or a client flag.
2. `node-postgres` resolves the query promise inside `_handleReadyForQuery`, so promise
   resolution **is** receipt of the server's own status, not a client-side guess.
3. It does not depend on `pg_stat_activity` visibility, which can be restricted and
   which cannot express "this exact transaction just ended".

A missing status byte fails closed: it is treated as not-verified, which means
quarantine, never release.

### 3. The release protocol

`scripts/labs/db-exec-tenant.sql` adds:

- `exec_release` — one row per generation: slot, `holder_epoch`, `ready_status`
  (`I`/`T`/`E`), verdict (`RELEASABLE`/`QUARANTINED`). First verdict wins.
- `record_terminal(generation, slot, epoch, status)` — records the verdict. Unknown
  status → `42501`. Non-`I` → `QUARANTINED`. A second, *differing* verdict →
  `42501`; a quarantine can never be upgraded by a later `I`.
- `release_decision(slot)` — takes `FOR UPDATE` on the slot row, so it serialises
  against a concurrent claim, then refuses on: never claimed, no verdict recorded,
  verdict recorded for a different `holder_epoch`, or `QUARANTINED`.
- `current_holder_epoch(slot)` — requires `holder_xid = pg_current_xact_id()`, so an
  epoch can only be read by the transaction that currently holds the slot.

The executor (`lib/collection-executor-node.ts`) performs, in order: probe on the
workload backend → read the status byte the server just sent → `record_terminal` on a
**separate verifier connection** → `BEGIN`/`release_decision`/`COMMIT` on that verifier
connection → only then return the backend to the free list. Any failure in that chain
returns the backend to service **not at all**: it is terminated out-of-band
(`pg_terminate_backend`, then polled for absence) and counted in
`quarantinedBackends`.

Because the decision is a separate transaction that locks the slot row, a stale
verifier cannot release a newer holder: the epoch check refuses it, and if a new claim
is in flight the decision blocks on the row lock until that claim commits or aborts.

| Scenario | Result |
| --- | --- |
| Normal completion, status `I`, epoch matches | **PASS** — released |
| Deadline fired, status `E` | **PASS** — quarantined, never reused |
| No verdict recorded (verifier crash before `record_terminal`) | **PASS** — release refused |
| Verdict recorded for an old `holder_epoch` | **PASS** — refused as stale |
| `QUARANTINED` then a contradicting `I` | **PASS** — refused `42501`, quarantine stands |
| Release decision while a claim transaction is open | **PASS** — blocks on the slot row lock, then permits |
| Refused before the claim (no authority acquired) | **PASS** — backend reused, no holder to verify |
| Every backend quarantined | **PASS** — capacity exhausted, refuses rather than reusing |

One deliberate design change: an unverifiable backend no longer poisons the whole
executor. Poisoning the instance on a single contained fault converts a contained
fault into a total outage. The backend is retired and capacity drops; **only losing
every backend** retires the instance, and recovery from that is an explicit restart,
not an invisible reconnect that would make a capacity number look healthy.

### 4. Retry proof against a real server-generated conflict

`lib/services/delivery-retry-proof.integration.test.ts` installs a `BEFORE INSERT`
trigger on `"Delivery"` that raises SQLSTATE `40001` from **inside PostgreSQL** on the
first insert only. The "have I fired yet" state is a **sequence**, because `nextval` is
non-transactional and therefore survives the rollback its own exception causes — an
earlier version using a table counter was rolled back and fired forever, which is how
a broken test can look like a stubborn failure.

Measured shapes:

| Path | Error seen by the service | Classified |
| --- | --- | --- |
| ORM write (`tx.delivery.create`) in `$transaction` | **`P2034`** — Prisma translates the server's 40001 itself | retried |
| Raw statement in `$transaction` | `P2010` + `meta.driverAdapterError` + `40001` | retried |
| Unique violation | `P2002` / `23505` | not retried here |

Result: the production retry loop survived the real conflict and committed **exactly
one** delivery; a replay returned the same `deliveryId` with `replayed: true` and did
not create a second row; a permanent conflict exhausted the bounded loop and left
**zero** partial rows.

**Limitation, stated rather than implied:** this conflict is genuinely generated by the
server, but it is *injected*, not produced by an organic serializable interleaving of
two real transactions. It proves the adapter shape, the classifier and the retry
control flow end-to-end; it does not prove that an organic conflict cannot land in a
window the loop does not cover. That remains **NOT TESTED**.

### 5. Regression gate

| Area | Command | Result |
| --- | --- | --- |
| Generation fence | `npx vitest run lib/collection-generation-fence.integration.test.ts` | **PASS 9/9** |
| Executor | `npx vitest run lib/collection-executor.integration.test.ts` | **PASS 12/12** |
| Release protocol (new) | `npx vitest run lib/collection-release-protocol.integration.test.ts` | **PASS 8/8** |
| Retry proof (new) | `npx vitest run lib/services/delivery-retry-proof.integration.test.ts` | **PASS 5/5** |
| Conflict classifier | `npx vitest run lib/services/delivery-transaction-conflict.test.ts` | **PASS 3/3** |
| Read authorization | `npx vitest run lib/db-fence-read-authorization.integration.test.ts` | **PASS 8/8** |
| Cancellation proof | `lib/cancel-terminal-proof` + `lib/cancel-late-hazard` | **PASS 9/9 + 1/1** |
| Write fence | `lib/db-fence-lab` (8) + `lib/db-fence-abandonment` (8) + boundary (1) | **PASS 17/17** |
| Exclusive lab | `npm test -- lib/exclusive-postgres-lab.integration.test.ts` | **PASS 24/24** |
| Full `lib/` | `JATA_FOODS_INTEGRATION=1 npx vitest run lib/` | **PASS 356 passed / 25 skipped (381)**, 88 files passed / 5 skipped |
| Typecheck | `npm run typecheck` | **PASS 0 errors** |
| Lint | `npm run lint` | **PASS 0 errors, 1 pre-existing warning** |
| Dependency audit | `npm audit --audit-level=moderate` | **PASS 0 vulnerabilities** |

The 25 skips are the suites that require the exact disposable database or a provider
sandbox and were not enabled in this run; each is listed by `vitest` output, and none
is counted as a pass. `gh run view --log` returned EOF on earlier increments, so raw CI
logs remain **NOT TESTED**; CI status is read from check-run annotations only.

### 6. Acceptance matrix

| Acceptance area | Result |
| --- | --- |
| Deadline cannot be defeated from inside a statement | **PASS** (adversarial, measured) |
| Deadline cannot be defeated by an earlier statement | **FAIL — PostgreSQL cannot prevent it**; contained by quarantine |
| Release only on independently verified terminal | **PASS** |
| Release decision serialised against a concurrent claim | **PASS** |
| Stale verifier cannot release a newer holder | **PASS** |
| Verifier crash before recording | **PASS** (release refused) |
| Missing / restricted / ambiguous evidence | **PASS** (fails closed) |
| Quarantine cannot be upgraded by later evidence | **PASS** |
| Capacity accounting through quarantine | **PASS** (`quarantinedBackends`, `available`) |
| Real `P2034` retried, exactly-once delivery | **PASS** (injected server-side fault) |
| Organic serialization interleaving | **NOT TESTED** |
| Fleet capacity | **BLOCKED** (no verified instance count or overlap) |
| Pooler behaviour | **NOT TESTED** |
| Production integration | **NOT INTEGRATED** |
| Independent security review | **OUTSTANDING** |

No production route, bootstrap, Prisma configuration, schema, migration, role, grant,
setting, deployment or provider was touched. PR #30 remains open, draft and unmerged.

## Increment 26 — organic serialization, release races and capacity recovery

Start `dead79c`. Same disposable PostgreSQL 16.16 environment. No production route,
bootstrap, Prisma configuration, schema, migration, role, grant or setting was touched.

### 1. Organic serialization conflict — PASS

Phase 25 proved the retry loop with a **server-injected** `40001`. This increment
produces the same SQLSTATE from PostgreSQL's own concurrency control, with no trigger
and no application-raised exception.

The mechanism, measured: a competing `SERIALIZABLE` transaction writes a `CustomerOrder`
row; the production `transitionDelivery` transaction **reads** that row (its transition
preconditions select `order.status`) and later **writes** it (`PICK_UP` moves the order to
`DISPATCHED`). The production transaction therefore holds an rw-antidependency on a tuple
the competitor changed, and PostgreSQL aborts it on commit.

Ordering is a **deterministic barrier**, not a sleep: the competing transaction commits
only after `pg_stat_activity` shows the production backend in `wait_event_type = 'Lock'`.
The production client carries a distinct `application_name` so the barrier observes that
specific backend.

| Observed fact | Value |
| --- | --- |
| Error Prisma surfaced | **`P2034`** |
| Underlying SQLSTATE | **`40001`** (Prisma translates it on the ORM path) |
| Attempts issued by the production loop | **2** |
| Aborted operation | `CustomerOrder.update` on attempt 1 |
| Committed | attempt 2 |
| Deliveries after success | **exactly 1** |
| Tracking events for the transition | **exactly 1** |
| Order status | `DISPATCHED` (moved once) |

Also verified: replay of the same request returns `replayed: true` with no second
delivery; concurrent duplicate requests during a conflict both end `PICKED_UP` with one
tracking event; and when **every** attempt is conflicted the loop stops after three
attempts, the delivery stays `ACCEPTED`, the order stays `READY_FOR_DISPATCH`, and no
tracking event or assignment side effect exists.

Two findings worth keeping:

- A unique-index race (`Delivery.orderId`) yields **`P2002` / `23505`, not `40001`**, even
  under `SERIALIZABLE` — unique enforcement does not produce a serialization failure.
- Prisma's translator is what turns the ORM-path `40001` into `P2034`; the raw-statement
  path keeps SQLSTATE nested at `meta.driverAdapterError`.

**Limitation, stated rather than implied:** the conflict is organic (PostgreSQL decides to
abort) but it is *arranged* by the test — one competitor transaction per attempt. It is
not evidence that an unprompted multi-writer workload cannot land in a window the retry
loop does not cover. That remains **NOT TESTED**.

### 2. Adversarial release — PASS

Twelve cases, each asserting a refusal. Three defects were found and fixed by these cases:

1. **`record_terminal` trusted its `p_epoch` argument.** It inserted the verdict row with
   whatever epoch the caller supplied. A stale verifier therefore could not *authorize*
   reuse (the decision compares epochs), but it could create the generation's **only**
   verdict row with a wrong epoch — and "first verdict wins" then permanently blocked the
   rightful holder from recording the truth. The insert is now bound to the slot's live
   generation **and** holder epoch in the same statement, and a mismatch raises `42501`.
2. **Caller identity was unenforceable as written.** The functions were
   `SECURITY DEFINER` **owned by a superuser**, and inside such a function `current_user`
   is the *definer* — measured as `ci`, not the caller. A caller-identity check there can
   never fire, and any caller could have the superuser write on its behalf.
   `record_terminal` now runs with **invoker** rights, checks `current_user`, and the
   verifier holds only `SELECT`/`INSERT` on `exec_release`. `release_decision` remains
   `SECURITY DEFINER` deliberately: it is read-only and returns a boolean, so running it
   as its owner grants no authority beyond asking.
3. **The workload could speak about terminal state.** Recording was granted to the
   workload role, so a **stale holder** could record a verdict for the *current* holder
   (it knows the slot and generation) and quarantine or release a lease it no longer
   owned. `record_terminal` is now granted to the verifier identity only; the workload
   keeps `EXECUTE` on the read-only decision.

| Adversarial case | Result |
| --- | --- |
| Terminal status byte missing | **PASS** — release refused |
| Status byte malformed / unexpected (`""`, `X`, `II`, `i`, `I `, NUL) | **PASS** — `42501`, no verdict row created |
| Client disconnect with the transaction open | **PASS** — no verdict, decision refuses |
| Verifier dies before taking the slot lock | **PASS** — release refused |
| Verifier dies holding the slot lock, uncommitted | **PASS** — nothing committed, no inherited permission |
| Delayed stale verifier after a newer holder | **PASS** — refused at record time |
| Decision racing a concurrent claim | **PASS** — blocks on the slot row until the claim ends |
| Stale holder releasing a newer holder's slot | **PASS** — `42501`; workload cannot record at all |
| Valid terminal racing a quarantine | **PASS** — quarantine stands, late `I` refused |
| `QUARANTINED` becoming reusable | **PASS** — per-generation, never upgraded |
| Connection failure during verification | **PASS** — no verdict invented; replacement recordings still work |
| Duplicated release decisions | **PASS** — five concurrent decisions agree, one verdict row |

The ReadyForQuery observer was also hardened: it now tracks a **sequence number**, so a
`SELECT 1` probe must advance the count by exactly one. A truncated, absent, duplicated or
out-of-sync frame is detected instead of being read as "idle", and an unrecognised status
byte clears the observation rather than leaving the previous one in place.

### 3. Per-backend retirement and capacity — PASS

Capacity is reported only in verifiable terms, and the numbers are asserted directly:

| Reported field | Meaning |
| --- | --- |
| `configured` | slots the instance was built with |
| `healthyAvailable` | backends the database declared releasable and that are idle in the pool |
| `inFlight` | operations holding a reservation |
| `quarantined` / `retired` | backends retired without a release verdict |
| `unverifiedInFlight` | in-flight backends not yet verified — never counted as recovered |
| `unexplained` | configured minus accounted; non-zero would expose an accounting bug |
| `retiredInstance` | true only when shutdown/retirement covered the instance |

Seven cases pass, including: one retirement while the others keep serving; three
retirements with exact arithmetic at every step; instance retirement only when every
backend is gone; recovery only through an **explicit restart** (waiting restores nothing);
concurrent admission during retirement; quarantined capacity never reported as available;
and clean shutdown during in-flight verification.

One real defect was found here: an operation whose verification completed **just after**
`stop()` had drained the pool pushed its verified backend into an already-emptied free
list, orphaning a healthy connection. Return-to-pool is now conditional on the instance
still running; a verified backend encountered during shutdown is closed cleanly rather
than terminated or leaked. `stop()` is also idempotent now — a second concurrent call
awaits the first instead of racing the drain.

A second defect surfaced only in CI (the local run did not reproduce it): retiring a
backend whose client was mid-write produced an unhandled `EPIPE` (`write EPIPE`), which
`vitest` reports as an unhandled error and which failed the job. Every connection close in
the executor now goes through one quiet path that attaches a socket error handler and
swallows the close-time rejection: a socket error after `pg_terminate_backend` is the
expected consequence of retiring a backend, not a fault in the operation.

### 4. Pooler topology — NOT TESTED (and not claimed)

There is **no supported pooler configuration in this repository**, no `pgbouncer`/`pgpool`
binary on PATH, nothing listening on 6432, and no package-manager privilege to install one.
Pooler behaviour is therefore **NOT TESTED**; no compatibility is claimed.

What was measured is the property a transaction pooler would break. The release protocol
requires that a backend belongs to exactly one owner from claim to verified release, and
that the ReadyForQuery status on a socket describes that owner's work. Three cases record
the fail-safe side of that:

- Ownership is bound to the **live transaction's xid**, not to a connection object. A
  second session cannot read the holder's epoch (`NULL`), and after the holder commits,
  even the original session cannot — ownership is exhausted, not cached on the socket.
- Two sessions observe independent ReadyForQuery streams; one left in a transaction block
  reports `T` while the other reports `I`. Handing the first backend to the second client
  would give it an inherited transaction block.
- The five assumptions a pooler would have to satisfy are recorded explicitly: session
  affinity, no transaction reuse, identity stability, GUC isolation, and no cross-client
  row-lock queueing.

Whether any real pooler preserves them is unverified. `Prisma` model integration stays
**BLOCKED**; fleet capacity stays **BLOCKED**.

### 5. Deadline and cancellation boundaries — unchanged, and guarded

The Phase 25 finding is not reopened: `statement_timeout` is an in-flight statement
deadline, a session owner can tamper with it between statements, and capacity is never
released because a deadline elapsed. Two regression guards were added so a future change
cannot silently reintroduce either hazard:

- A backend whose deadline fired (server reports `E`) cannot be released no matter how
  long the client waited, and a later `I` is refused (`42501`).
- A cancellation-exposed backend stays quarantined through repeated checks with no expiry
  and no re-record path; the only route forward is a **new generation**, and the old
  quarantine is untouched by the new holder's success.

### 6. Regression gate

| Area | Command | Result |
| --- | --- | --- |
| Organic serialization (new) | `npx vitest run lib/services/delivery-organic-serialization.integration.test.ts` | **PASS 5/5** |
| Injected-conflict retry | `npx vitest run lib/services/delivery-retry-proof.integration.test.ts` | **PASS 5/5** |
| Release protocol | `npx vitest run lib/collection-release-protocol.integration.test.ts` | **PASS 10/10** |
| Release races (new) | `npx vitest run lib/collection-release-adversarial.integration.test.ts` | **PASS 12/12** |
| Capacity (new) | `npx vitest run lib/collection-capacity-retirement.integration.test.ts` | **PASS 7/7** |
| Pooler boundary (new) | `npx vitest run lib/collection-pooler-boundary.integration.test.ts` | **PASS 3/3** |
| Generation fence | `npx vitest run lib/collection-generation-fence.integration.test.ts` | **PASS 9/9** |
| Executor | `npx vitest run lib/collection-executor.integration.test.ts` | **PASS 12/12** |
| Conflict classifier | `npx vitest run lib/services/delivery-transaction-conflict.test.ts` | **PASS 3/3** |
| Read authorization | `npx vitest run lib/db-fence-read-authorization.integration.test.ts` | **PASS 8/8** |
| Cancellation | `cancel-terminal-proof` + `cancel-late-hazard` | **PASS 9/9 + 1/1** |
| Write fence | `db-fence-lab` (8) + `db-fence-abandonment` (8) + boundary (1) | **PASS 17/17** |
| Exclusive lab | `npm test -- lib/exclusive-postgres-lab.integration.test.ts` | **PASS 24/24** |
| Full `lib/` | `JATA_FOODS_INTEGRATION=1 npx vitest run lib/` | **PASS 385 passed / 25 skipped (410)**, 92 files passed / 5 skipped |
| Typecheck | `npm run typecheck` | **PASS 0 errors** |
| Lint | `npm run lint` | **PASS 0 errors, 1 pre-existing warning** |
| Dependency audit | `npm audit --audit-level=moderate` | **PASS 0 vulnerabilities** |
| Clean-archive build | `git archive` → `next build` | **PASS** |

The 25 skips are suites that need the exact disposable database or a provider sandbox and
were not enabled in this run; each is listed by `vitest`, and none counts as a pass.

### 7. Acceptance matrix

| Acceptance area | Result |
| --- | --- |
| Organic PostgreSQL serialization abort (40001) | **PASS** |
| Production retry recovers from it, exactly-once | **PASS** (2 attempts, 1 delivery) |
| Idempotent replay and concurrent duplicates | **PASS** |
| Exhausted retries leave no partial state | **PASS** |
| Missing / malformed / stale terminal evidence refused | **PASS** |
| Verifier crash before and during the decision | **PASS** |
| Stale holder cannot record or release | **PASS** |
| Quarantine never upgraded | **PASS** |
| Slot row lock serializes decision vs claim | **PASS** |
| Per-backend retirement without instance poisoning | **PASS** |
| Capacity accounting exact through retirement | **PASS** |
| Recovery only by explicit restart | **PASS** |
| Shutdown during in-flight verification | **PASS** |
| Real pooler behaviour | **NOT TESTED** |
| Unprompted multi-writer serialization window | **NOT TESTED** |
| Prisma model integration | **BLOCKED** |
| Fleet capacity | **BLOCKED** |
| Production integration | **NOT INTEGRATED** |
| Independent security review | **OUTSTANDING** |
