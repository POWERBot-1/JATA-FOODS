# Collection database connection ownership and terminal boundaries

## Status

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

This candidate is **not implemented**. Prisma's interactive transaction returns its connection before an independent application verification step, while rewriting the catalogue with a direct driver would need reviewed SQL/model equivalence, isolation, pagination, timeout settings, adapter support, capacity budgets, monitoring permissions and pooler semantics. A second uncontrolled pool is not acceptable. Neither PID polling nor an ad hoc extra observer is safe to wire into the existing application without these guarantees and authorization. There is no reset endpoint or automatic process recycle.

## Pooler and governance

No PgBouncer executable, container runtime or local build dependencies (`pkg-config`, autotools, bison/flex and libevent/OpenSSL development headers) are installed. The official upstream release inspected offered a source archive and a Windows binary, not a directly usable Linux binary. This environment's outbound policy does not permit ordinary Debian package hosts. A safe compatible isolated local pooler was not provisioned: **pooler-mediated behavior NOT TESTED**. Direct pg `Pool` reuse is not external transaction/session pooler evidence. Hosted testing remains **BLOCKED** until the owner designates an isolated JATA FOODS environment and authorizes the specific fault scope. No production deployment, migration, configuration change or provider activation occurred. Independent security review remains outstanding.
