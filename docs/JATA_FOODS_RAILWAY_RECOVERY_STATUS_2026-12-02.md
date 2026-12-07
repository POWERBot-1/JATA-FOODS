# JATA FOODS Railway recovery and customer-access status

**Snapshot:** 2026-12-02
**Scope:** Continue PR #52 on `arena/fe40b759-jata-foods`. Railway is the only requested deployment platform. This is an evidence report, not a deployment or production approval.

## Executive status

**Marketplace/customer access: BLOCKED / NOT VERIFIED. Production activation: BLOCKED and not authorized.** No Railway preview or production environment was inspected from an authorized Railway console in this review. The Railway connector lookup returned `unsupported`; a GitHub repository-hooks request returned HTTP 403 (`Resource not accessible by integration`). No preview, deployment, service settings, variables, logs, metrics, PostgreSQL service, domains, DNS, or TLS state could therefore be independently confirmed.

PR #52 was rechecked as **OPEN / DRAFT**, base `main`, current head at the evidence checkpoint `703fdbabb17d68bc0c2b329f6eb8de5ddb47645c`. Its exact-head quality run [47873046301](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/47873046301) passed. This is GitHub CI evidence only; it is not Railway deployment or independent customer-journey evidence. The report and local test evidence below are linked from the existing PR; no second PR was created, and the PR was not merged or marked ready.

The user-reported absence of a current preview and of PostgreSQL/`DATABASE_URL` in preview or production remains **unverified here**. The GitHub deployments API returned an empty list for the queried PR SHA; that API result does **not** prove Railway has no deployment. No Railway deployment was intentionally started. The existing three-day deployment cap was not changed and must remain binding.

No production variable/secret, database, DNS/domain/TLS, Meta, payment, customer message, or production deployment was changed. No database migration or real order/payment was performed.

## Consolidated verdicts

| Area | Verdict | Test/deployment/commit/evidence reference and finding |
| --- | --- | --- |
| PR state and exact source | **PASS** | Rechecked PR [#52](https://github.com/POWERBot-1/JATA-FOODS/pull/52): OPEN / DRAFT, base `main`, head `703fdbabb17d68bc0c2b329f6eb8de5ddb47645c` at the evidence checkpoint. No branch switch, merge, or second PR. |
| GitHub CI | **PASS** | [Run 47873046301](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/47873046301), exact head `703fdbabb17d68bc0c2b329f6eb8de5ddb47645c`, quality job succeeded. It ran Prisma validate/generate, disposable PostgreSQL 16 `db push`, typecheck, lint, the CI test suite, build with `DATABASE_URL` unset, and the synthetic marketplace smoke. CI is not Railway evidence. |
| Local Prisma URL safety | **PASS (focused tests only)** | `npm test -- --reporter=dot lib/services/prisma-config-safety.test.ts lib/integrations/whatsapp/cloud-api.test.ts lib/integrations/whatsapp/normalize-webhook.test.ts lib/integrations/whatsapp/scope-webhook.test.ts lib/services/payment-evidence.test.ts lib/integrations/paystack/test-lab.test.ts`: **6 files / 43 tests passed**. The URL tests cover unset/blank CLI config and fail-closed runtime URL resolution. No database connection was attempted. |
| Local lint / diff hygiene | **PASS (scoped)** | `npx eslint lib/db.ts lib/db-url.ts lib/services/prisma-config-safety.test.ts` and `git diff --check` passed. Earlier repository-wide lint passed with two existing warnings; the scoped command is the validation for this update. |
| Local broad buyer/customer tests | **BLOCKED** | Earlier broader local run: **33 suites / 158 tests passed; 7 suites failed to load** because `@/generated/prisma/client` was unavailable. Local Prisma client generation then failed at the Prisma engine download (TLS disconnect from `binaries.prisma.sh`). These are not assertion failures and do not establish customer journey readiness. |
| Railway GitHub/preview configuration | **BLOCKED** | Railway connector was `unsupported`; GitHub hooks API returned HTTP 403. No configuration could be inspected. No current preview reason is established. Use only the already-configured PR-preview mechanism if an authorized operator confirms it exists; do not manually deploy or create a replacement mechanism. |
| Railway deployment identity/build/runtime | **BLOCKED** | No Railway deployment ID, source SHA, build output, runtime logs, service identity, restart policy, or health-check configuration was available. A user-reported prior error names deployment `b2ae5fd8-fa74-4018-a911-78cf95c7822a` and `PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL`; its source/config provenance and current status were not verified. |
| Preview route/HTTP/5xx behavior | **NOT TESTED** | No preview base URL was independently established. No critical-route response codes, response latency, 5xx distribution, or route availability were measured. Source `/api/health` is process-liveness only, not DB/provider readiness. |
| Railway port/readiness/restart/resource evidence | **NOT TESTED** | No Railway process logs, port binding, health-check/restart events, crash evidence, CPU/memory/resource history, or runtime metrics were inspected. |
| Domain reachability/DNS/TLS | **NOT TESTED** | No external reachability, apex/www redirects, DNS targets, certificate validity, or Railway domain binding was checked. No DNS or domain setting was changed. |
| PostgreSQL 16 partial-migration rehearsal | **BLOCKED / NOT TESTED** | CI uses disposable PostgreSQL 16 and `prisma db push`; it does not apply/replay the six checked-in SQL migrations. No local PostgreSQL/container tools are installed. No migration ordering, repeatability, recovery/rollback, or post-migration schema comparison was executed. |
| Runtime `DATABASE_URL` and DB paths | **BLOCKED for Railway; PASS for config boundary tests** | Locally, `DATABASE_URL` and `JATA_FOODS_INTEGRATION` were unset. `prisma.config.ts` omits the datasource for unset/blank URLs; `lib/db.ts` now resolves blank/unset values to the intentionally unroutable `.invalid` runtime fallback. No real Railway URL was accessed or invented. |
| Actual `PHONE_MISMATCH` root cause | **BLOCKED — unknown** | The webhook code has multiple exact mismatch gates (configured business E.164, repository channel number/phone ID/WABA ID, and scoped callback metadata/display number). Local synthetic tests do not establish which deployed value caused the report. No real provider payload, secret, or Railway variable was viewed. |
| Meta historical 403/live webhook | **BLOCKED / NOT TESTED** | Signature/scope/normalization and HTTP mapping have synthetic coverage; no Meta console, historical provider response, signed live callback, retry, or production persistence was inspected. No tokens, secrets, verification values, or full sensitive payloads were logged. |
| Buyer identity to authorized order | **NOT TESTED end-to-end** | Code and synthetic CI tests do not demonstrate an independent buyer journey against a Railway preview. No external authentication, registration/phone normalization, existing-identity match/link, session ownership, tenant isolation, cart/quote/order journey, or real order was exercised in this review. Public marketplace/product pages indicate ordering is not enabled for the public path. |
| Payment verification | **PASS for isolated test safeguards; NOT TESTED with provider sandbox** | The local Paystack test-lab and payment-evidence tests passed in the 6-file run. They use synthetic data/fake transport and are not provider sandbox settlement or live payment evidence. No real payment/order was created. |
| Production activation | **BLOCKED — not authorized** | No production deployment, database operation, migration, variable/secret change, DNS/domain change, payment, customer communication, or production traffic test was approved or performed. |

There is no confirmed application assertion failure in this evidence set. The blocked/unavailable checks above must not be re-labelled as passes or treated as proof of failure.

## Railway evidence capture required before any preview acceptance

| Required evidence | Verdict | Current evidence / gap |
| --- | --- | --- |
| Exact Railway project/service/environment and existing PR-preview mechanism | **BLOCKED** | No Railway inspection capability. GitHub hooks access was denied. Project/service identifiers supplied in earlier notes remain reported targets, not independently verified identities. |
| Why a current preview is absent | **BLOCKED** | User reported no preview. Cause is **not established**: it could not be determined whether preview deployments are disabled, filtered for drafts, blocked by GitHub/Railway integration, failing before deployment, expired, or otherwise unavailable. Do not guess or create a manual deployment. |
| Deployment ID, deployed commit, build/runtime logs | **BLOCKED** | No current Railway deployment record/logs. GitHub deployments query for `703fdbabb17d68bc0c2b329f6eb8de5ddb47645c` returned `[]`; this is not conclusive for Railway. |
| Port binding, health-check behavior, restarts/crashes | **NOT TESTED** | No runtime/log access. `/api/health` only reports process liveness in source. |
| Critical-route responses and HTTP/5xx distribution | **NOT TESTED** | No verified preview URL or request telemetry. |
| CPU/memory/resource use and crash/restart history | **NOT TESTED** | No Railway metrics/logs available. |
| Domain reachability, DNS, TLS, redirects | **NOT TESTED** | No live route or DNS/TLS check was made. |
| Existing three-day deployment cap | **NOT TESTED; binding** | Threshold was not inspected or changed. Any future preview must use the existing capped PR-preview mechanism and remain within the three-day limit. |

## Prisma and migration findings

- `prisma.config.ts` trims `DATABASE_URL` and omits datasource configuration when unset or blank. This avoids accidentally selecting a database for real Prisma CLI operations; an explicit URL is required for database commands.
- `lib/db.ts` previously passed an empty `DATABASE_URL` through to the PostgreSQL adapter. The local `pg-connection-string` probe showed that an empty string can be parsed as a default connection rather than a deliberate target. This update centralizes runtime URL resolution in `lib/db-url.ts`: unset, blank, or whitespace-only runtime values resolve to the deliberately unroutable `.invalid` fallback; explicit nonblank URLs are trimmed and retained. The fallback is not a usable database URL and must never be used for migrations or treated as a configured runtime database.
- The focused config tests assert datasource omission for unset/blank URLs and assert the fail-closed runtime resolver for unset/blank/whitespace inputs. They do not open a database connection. `DATABASE_URL` and `JATA_FOODS_INTEGRATION` were unset locally.
- Local `env -u DATABASE_URL npm run db:generate` stopped before generation because Prisma could not download `schema-engine.gz.sha256` from `binaries.prisma.sh` (TLS socket disconnected). This is a network/tooling blocker, not a successful local generation or a database attempt. The broader local test failures are consistent with the generated client being unavailable.
- The passing GitHub job uses disposable PostgreSQL 16 containers and runs `prisma db push`; that is a synthetic schema setup, not a rehearsal of checked-in SQL migrations or any Railway database.
- Six SQL migrations are present: buyer cart, buyer quote requests, supplier quote offers, buyer quote-offer selection, procurement-review capability, and procurement-review decisions. They depend on existing schema objects; there is no complete bootstrap/baseline and no `prisma/migrations/migration_lock.toml`. They do not establish which migrations, if any, a Railway database has applied.
- No baseline was fabricated, no migration marked complete, and no SQL migration generated, changed, or applied. Ordering, repeatability, recovery/rollback, and final schema consistency remain unverified. Rehearse only after the true baseline is identified, on disposable PostgreSQL 16, with explicit recovery evidence.

## `PHONE_MISMATCH`, identity, and buyer-flow findings

`POST /api/webhooks/whatsapp` passes configured `WHATSAPP_BUSINESS_PHONE_E164` and alias-resolved phone-number/WABA IDs into ingestion. Ingestion verifies the signature, normalizes the configured number to E.164, compares it to repository channel constants, then scopes the callback using WABA ID, phone-number ID, and display number. Any of those checks can produce `PHONE_MISMATCH`, which the route maps to HTTP 403. The code explains possible causes but does **not** establish which one occurred in the reported Railway case.

The local synthetic webhook tests cover phone normalization, scoped/foreign/missing callback metadata, signature handling, and HTTP status mapping; they do not use deployed identifiers or diagnose the original 403. Customer identity/security integration tests use disposable data in CI, but no live registration or callback was performed here. The exact registration-country-code/E.164, existing-customer/WhatsApp identity linking, session ownership, and cross-tenant journey still require a reproducible isolated test against the actual intended schema and disposable data.

No independent buyer authentication-to-order journey ran. CI's marketplace smoke verifies a synthetic public catalogue, not a complete authenticated buyer journey. No real order or payment was created. The Paystack safeguards exercised locally are test-lab controls using synthetic references and fake transport; provider-supported sandbox verification remains untested.

## Evidence and changes included with this update

- Rechecked PR #52 OPEN/DRAFT and captured exact pre-update head `703fdbabb17d68bc0c2b329f6eb8de5ddb47645c`; quality run [47873046301](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/47873046301) passed at that exact SHA.
- Added `lib/db-url.ts` and updated `lib/db.ts` so blank/unset runtime URLs fail closed instead of passing an empty connection string to the adapter.
- Expanded `lib/services/prisma-config-safety.test.ts` to test blank/unset Prisma datasource configuration and the runtime URL resolver.
- This report records the current evidence gaps and exact local test command/results. The 6-file local test run passed **43/43**; scoped ESLint and `git diff --check` passed. Local client generation was blocked by the Prisma engine TLS download as described above.
- The local checkout began on base `9fd75c959ab75df99c1f89b0fac420fc18d1bf8e`, with the fetched PR-tree files present in the worktree but not indexed on that base. Before this update, all 749 files in fetched PR tree `703fdbabb17d68bc0c2b329f6eb8de5ddb47645c` matched local contents; this update changes only `lib/db.ts`, `lib/services/prisma-config-safety.test.ts`, adds `lib/db-url.ts`, and updates this report. The worktree and recovery copies were not reset or discarded. See the existing PR's current head/checks for post-update commit and CI evidence.

## Safe next steps

1. Obtain an authorized Railway inspection path or sanitized evidence from an authorized operator. Verify project/service/environment identity and whether the existing PR-preview mechanism is configured; do not manually stage Railway changes or deploy production.
2. If an existing PR preview is confirmed, use only that mechanism, keep the three-day cap, and capture deployment ID/source SHA, build/runtime logs, startup/port behavior, health/restarts, critical-route responses, 5xx distribution, resources, crashes, and domain/DNS/TLS reachability. Do not change production variables or secrets.
3. Inspect database identity and migration history read-only. Identify the real baseline, then rehearse migration order/repeatability/recovery and schema consistency against disposable PostgreSQL 16. Do not apply partial migrations to production or invent a baseline.
4. Compare the exact configured WhatsApp number/phone ID/WABA mapping against Meta's authorized records; inspect sanitized historical 403/error diagnostics. Reproduce `PHONE_MISMATCH` with a provider-signed test callback and correct/incorrect synthetic IDs before drawing a root-cause conclusion.
5. Run isolated registration, country-code/E.164 normalization, existing WhatsApp identity matching/linking, session ownership, tenant-isolation, and buyer authentication-to-authorized-order tests against disposable data. Keep real orders, payments, and customer messages out of scope.
6. Test payment verification only with provider-supported sandbox facilities and test-only safeguards. Production activation requires separate explicit approval after independent security, migration/recovery, domain, Meta, payment, customer-journey, monitoring, and cost acceptance.

**This report is not Railway deployment evidence, database migration approval, customer-journey acceptance, payment authorization, or production go-live approval.**
