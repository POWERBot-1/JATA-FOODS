# Production database migration and recovery plan

**Status:** Draft engineering control; not an approval to connect or change a persistent database.  
**Repository:** `POWERBot-1/JATA-FOODS`  
**Snapshot:** 2026-12-02

## 1. Verified starting point

- The integrated Prisma schema is `prisma/schema.prisma`.
- `prisma.config.ts` adds a datasource URL only when `DATABASE_URL` is present; the checked-in config does not call Prisma's throwing `env("DATABASE_URL")` helper. `npm run build` runs Prisma client generation and Next.js build. Runtime database-backed features still require a valid `DATABASE_URL`.
- The repository contains six checked-in `prisma/migrations/*/migration.sql` files, but no `migration_lock.toml`. Their presence does not prove any persistent database applied them or establish a production baseline.
- CI currently runs Prisma validation/generation and `prisma db push` against an ephemeral PostgreSQL test database. This validates schema compatibility and application tests; it does not rehearse `prisma migrate deploy` or establish production migration state.
- No production database has been inspected or migrated as part of consolidation. The presence, contents and current schema of any persistent JATA FOODS database are therefore **unknown**.

**Non-negotiable:** Never point CI's `prisma db push`, `prisma migrate dev`, reset, seed, or destructive test setup at staging or production. Do not infer that a database is empty.

## 2. Migration strategy decision

Adopt versioned Prisma migrations as the only persistent-environment schema change mechanism.

1. Treat the current integrated schema as the proposed application schema, not as proof of an existing database schema. First reconcile the six checked-in partial migrations into a coherent, reviewed history. Do not treat them as a bootstrap or mechanically add a full-schema initial migration beside them; that can duplicate their objects and does not establish their historical baseline.
2. Determine whether each target database is genuinely empty or already contains data/schema before choosing a baseline procedure.
3. For a genuinely empty disposable database, create a coherent complete migration chain from the reviewed schema using the Prisma CLI version pinned in the lockfile, with a PostgreSQL `migration_lock.toml`. Review SQL manually for table/enum/index/constraint creation, referential actions, defaults and PostgreSQL-specific behavior. Apply the exact chain to a second fresh disposable database using `prisma migrate deploy` before accepting it.
4. For any pre-existing database, first take a verified backup and produce a schema diff against the proposed baseline. Reconcile every difference and preserve data. A baseline/adoption operation must be separately reviewed; never run an initial create-all migration against an existing schema.
5. Commit the coherent migration SQL and metadata. CI must apply migrations to a fresh disposable PostgreSQL database with `prisma migrate deploy` and run the full test suite; `prisma db push` is schema validation only, not migration CI. Add an upgrade test from the prior accepted migration once a persistent staging baseline exists.
6. Persistent environments use only the reviewed deploy-migrations command, never schema push or development migration commands.

No migration SQL is generated or applied by this document.

## 3. Required pre-migration evidence

Before any persistent database change, collect and review:

- Environment identity and owner: development, staging or production; exact host/project/branch/database name.
- Confirmation that the connection is not a production target during rehearsal.
- Current PostgreSQL version, extensions, collation/time zone, schema objects, row counts and database size.
- Current migration table state, if present, and exact deployed application commit.
- Backup/snapshot identifier, creation time, retention, encryption and restore permissions.
- Application compatibility window and any required maintenance/read-only period.
- Migration SQL, expected locks/duration, table rewrites, data backfills, constraints and index-build impact.
- Named operator and independent reviewer, with a documented approval record.

Secrets and full connection strings must not be copied into repository documents, logs, pull-request comments or chat.

## 4. Expand/contract and data safety

- Prefer additive changes first: nullable columns, new tables and compatible indexes.
- Deploy application code that can read old and new representations before backfilling or switching writes.
- Backfills must be bounded, resumable, idempotent, observable and tested on representative non-production data.
- Add NOT NULL, uniqueness and foreign-key constraints only after data validation and a separately reviewed enforcement step.
- Remove or rename old columns only in a later release after all deployed code has stopped using them.
- Avoid long blocking index builds and table rewrites during customer traffic; choose PostgreSQL-safe operations based on measured table size and server version.
- Monetary, payment, stock, consent, supplier-approval and audit records require explicit reconciliation checks before and after migration.

## 5. Rehearsal and recovery acceptance

A staging rehearsal must demonstrate all of the following before production is considered:

1. Create a fresh encrypted backup/snapshot and record its identifier.
2. Restore it into an isolated recovery database; prove the restored application can read critical records.
3. Apply the exact reviewed migration set using the production migration command and target PostgreSQL major version.
4. Run schema checks, application smoke tests, authorization tests, payment/stock/consent invariants and data reconciliation.
5. Measure migration duration, lock impact and application compatibility.
6. Demonstrate application rollback to the prior release while retaining the migrated schema, or document a tested forward-fix path. Do not assume database down-migrations are safe.
7. Restore the pre-migration snapshot into a separate isolated database and verify critical counts/checksums and application readability.
8. Record results, timestamps, operator, reviewer, commit SHA, migration checksums and recovery point.

A backup is not accepted until a restore has been demonstrated. Define and approve explicit recovery point and recovery time objectives before production.

## 6. Production execution gate

Production execution remains **BLOCKED** until all items below are evidenced:

- Owner explicitly authorizes the specific production database operation and maintenance window.
- Independent database/security reviewer approves the exact migration SQL and recovery evidence.
- Fresh backup and restore test are verified.
- Staging rehearsal passed on the same migration commit and compatible PostgreSQL version.
- Deployment/rollback plan, monitoring, incident contact and stop conditions are documented.
- No unrelated provider activation, live messaging, charges, payouts, supplier commitments or deployment is bundled into database approval.

During execution, capture pre/post migration checks, migration history, application health, error rates, queue state and business invariants. Stop on unexpected schema drift, failed checks, data loss indicators or sustained error/latency thresholds. Preserve evidence; do not improvise destructive rollback.

## 7. Current blockers and separate schema review

- **BLOCKED:** Six migration SQL files are checked in, but they are not a complete deployable history. The first four add buyer cart/quote/offer tables that reference pre-existing core tables; `20261202020000_procurement_review_capability` alters the pre-existing `StaffCommerceCapability` enum; the final procurement-decision migration extends another enum and adds a table. There is no initial baseline migration or `prisma/migrations/migration_lock.toml`. They cannot safely initialize an empty database, and their application status against any existing database is unknown.
- **NOT TESTED:** CI uses `prisma db push` on a disposable PostgreSQL database; that does not execute or validate these SQL migrations with `prisma migrate deploy`.
- **NOT TESTED:** No staging database identity, baseline diff, migration rehearsal, backup restore or recovery objective is evidenced.
- **NOT TESTED:** No production database has been inspected; do not assume it exists or is empty.
- **Separate design review required:** The current schema has a `Payment` state record but no explicit append-only provider-event/reconciliation ledger model in this schema snapshot. Inventory movements exist, but reservation/allocation invariants and FEFO behavior require service-level review. These are domain acceptance gaps, not solved by creating migrations.

## 8. Acceptance record template

| Evidence | Required result | Status |
| --- | --- | --- |
| Database/environment identity | Exact host/project/branch confirmed without exposing secrets | NOT TESTED |
| Baseline/schema diff | Reconciled and independently reviewed | BLOCKED |
| Versioned migration set | Reviewed SQL committed and checksum recorded | BLOCKED |
| Fresh database CI migration | Pass on disposable PostgreSQL | NOT TESTED |
| Staging upgrade rehearsal | Pass on representative isolated data | NOT TESTED |
| Backup restore drill | Critical records and application verified | NOT TESTED |
| Recovery objectives | Owner-approved RPO/RTO | NOT TESTED |
| Production authorization | Explicit approval for exact operation/window | BLOCKED |

**This plan is a control design only. It does not authorize database provisioning, credentials access, migration, production deployment or live business operations.**
