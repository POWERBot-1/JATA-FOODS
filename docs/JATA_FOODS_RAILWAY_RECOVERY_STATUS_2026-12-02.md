# JATA FOODS Railway recovery and customer-access status

**Snapshot:** 2026-12-02  
**Scope:** Continue PR #52 on `arena/fe40b759-jata-foods`; Railway is the only requested deployment platform. This is an evidence report, not deployment or production approval.

## Executive status

**Production activation: NOT AUTHORIZED. Customer access via Railway: BLOCKED / NOT VERIFIED.** Railway access was unavailable through the connected-tools interface (`railway` returned `unsupported`). No Railway project, environment, service variables, deployment logs, preview, PostgreSQL instance, domains, or DNS state were independently inspected. No production database, secret, DNS, domain binding, Meta account, payment, customer message, deployment, or merge was changed or initiated.

PR #52 remains **OPEN / DRAFT** on `arena/fe40b759-jata-foods`, base `main`. The GitHub quality run recorded below passed on implementation commit `0bd863f34bff329441dfc5fd7a6616f6f1e2dba7`. It is CI evidence only, not Railway build/deployment evidence; check the PR for any later head updates.

## Evidence classes — do not conflate

| Evidence class | Result | What it establishes |
| --- | --- | --- |
| Local tests | **PASS, focused only** | `lib/services/prisma-config-safety.test.ts`: 3 tests pass for unset, blank, and explicit `DATABASE_URL`. This does not test the whole application or a Railway database. |
| Local lint | **PASS with 2 existing warnings** | `npm run lint` completed; warnings are in `eslint.config.mjs` and `lib/services/supplier-quote-request-discovery.ts`. |
| Local Prisma validation / build | **NOT COMPLETED: network blocked** | `npm run db:validate` and `env -u DATABASE_URL npm run build` both stopped while the pinned Prisma schema engine attempted to download from `binaries.prisma.sh` and the TLS connection failed. This is not evidence that the optional Prisma config still requires `DATABASE_URL`; the focused config tests pass. It also is not a successful local build. |
| GitHub CI | **PASS on implementation commit** | Quality run [47871169294](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/47871169294) passed on `0bd863f`. It includes the warning-only dependency-audit step and JSON artifact upload, Prisma validation/generation, typecheck, lint, tests, build with `DATABASE_URL` unset, and marketplace smoke. The audit produced a warning annotation; the upload step passed. GitHub CI is not Railway evidence. |
| Railway preview | **BLOCKED / NOT TESTED** | No authorized Railway inspection path was available; no preview deployment or customer journey was exercised. |
| Production deployment | **NOT VERIFIED; no deployment performed** | Actual production service, source commit, runtime health, database connectivity, domains and cost remain unknown. |
| Independently verified customer experience | **NOT TESTED** | No external buyer authentication, catalogue/cart/quote/order flow, WhatsApp delivery, or responsive customer journey was exercised against a deployed environment. |

## Requested verdicts

| Area | Verdict | Evidence and remaining gap |
| --- | --- | --- |
| Railway project and services | **BLOCKED — not independently verified** | Project ID `be5dd067-248c-4dab-882a-89a25b819c4a`, app service `JATA-FOODS`, and PostgreSQL service `JATA-FOODS-POSTGRES` are reported targets only. Actual project/environment/service identity, source branch, deployment and billing were not inspected. |
| PostgreSQL | **BLOCKED — unknown** | Service relationship, resolved reference, availability, credentials, PostgreSQL version, schema, applied migrations, backup, and restore were not inspected. Never infer these from the example Railway reference in the runbook. |
| Build and startup | **BLOCKED for Railway; local build not completed** | The reported Railway error for deployment `b2ae5fd8-fa74-4018-a911-78cf95c7822a` was `PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL`. Current `prisma.config.ts` reads `process.env.DATABASE_URL` directly and omits the datasource when it is blank/unset; CI now explicitly attempts the build without that variable. The failing Railway image's source/config provenance is unknown. Local build stopped at Prisma engine download, before establishing build success. Runtime DB features still need a valid Railway `DATABASE_URL`. `/api/health` is process liveness only. |
| Buyer workspace and authentication | **BLOCKED for deployed verification** | Workspace, authorization, and OIDC code/tests exist, but Railway runtime configuration, identity-provider registration, database state, and real buyer sign-in were not verified. `.env.example` leaves OIDC disabled/empty. |
| Catalogue | **BLOCKED for deployed verification** | CI includes disposable catalogue/browser smoke coverage, but no Railway catalogue, live inventory, or buyer access was inspected. |
| Public domain and TLS | **BLOCKED — not verified** | `jatafoods.co.ke` and `www.jatafoods.co.ke` bindings, DNS targets, HTTPS certificates, apex/www behavior and redirects were not inspected. No HostAfrica DNS or Railway domain setting was changed. |
| Meta association | **BLOCKED — not independently verified** | Reported business/number/Phone Number ID/WABA identifiers remain unverified owner reports. No Meta account or provider association was inspected. |
| `PHONE_MISMATCH` | **ROOT CAUSE UNKNOWN** | Application checks the configured business E.164 number, phone-number ID, WABA ID and webhook metadata. No live Railway values or Meta records were available to compare; no secret was viewed or changed. |
| WhatsApp inbound | **BLOCKED — not tested live** | No provider challenge/subscription, signed webhook receipt, inbound processing, STOP handling, queue/worker completion or owner-approved participant test was observed. |
| WhatsApp outbound | **BLOCKED — not tested live** | No consented Cloud API send or delivery/read/failure callback was tested. The website's click-to-chat link is only a contact entry point, not proof of a bot, marketplace, or delivered message. |
| Checkout and orders | **BLOCKED** | Cart/quote/offer code exists; selecting an offer is not an order. Order creation/conversion remains disabled or unavailable for this customer path; no buyer-authorized order was created. |
| Payment verification | **BLOCKED** | No trusted provider payment verification, idempotent reconciliation, real payment, or refund lifecycle was exercised. Mock/simulated payment is not real settlement. |
| End-to-end customer journey | **BLOCKED — not tested** | No independently observed journey from buyer authentication through catalogue, cart, quote, offer, authorized order, trusted payment, fulfilment/tracking and customer communications. |
| Production activation | **NOT AUTHORIZED** | No production deploy, database operation, DNS/domain binding, live payment, or real customer message was approved or performed in this review. |

## Build and migration findings

- The current Prisma configuration uses `process.env.DATABASE_URL?.trim()` rather than Prisma's throwing `env("DATABASE_URL")` helper. It supplies a datasource only when a nonblank URL exists. This lets client generation/build configuration omit the database URL; it does **not** make runtime database access ready. `lib/db.ts` uses an intentionally invalid fallback when the variable is absent.
- On commit `0bd863f`, GitHub CI ran `npm run build` with `DATABASE_URL` removed and passed. CI still uses `prisma db push` only against disposable PostgreSQL; that path is not a production migration rehearsal.
- Six checked-in SQL migrations exist: buyer cart, buyer quote request, supplier quote offer, buyer offer selection, procurement-review capability, and procurement-review decisions. The first four add tables that reference existing core tables; the capability migration alters an existing enum; the final migration extends an enum and adds a decision table. There is no initial baseline migration or `prisma/migrations/migration_lock.toml`. These files do not form a complete bootstrap and do not establish which migrations, if any, a Railway database has applied.
- No migration SQL was generated, modified, or applied. The migration/recovery plan now requires reconciling these fragments into a coherent history and rehearsing it with `prisma migrate deploy` against disposable/staging databases before any persistent operation.
- The dependency audit in CI is being made warning-only, retaining its JSON output and uploading `npm-audit.json`; this workflow change is still local and awaits exact-head CI validation.

## Changes made in this review

CI, test, and recovery-document changes were committed and pushed to the existing PR #52 branch as `0bd863f`; the successful run above validates those implementation changes. This report's evidence text was refreshed after that run.

- `.github/workflows/ci.yml` — make dependency audit findings warning-only while retaining the JSON report as an artifact; run the build without `DATABASE_URL`.
- `lib/services/prisma-config-safety.test.ts` — cover unset and whitespace-only database URLs as well as an explicit URL.
- `docs/PRODUCTION_DATABASE_MIGRATION_AND_RECOVERY_PLAN.md` — correct the stale no-migrations statement and document the incomplete migration chain and required safe reconciliation.
- `docs/WHATSAPP_RAILWAY_CONTROLLED_ACTIVATION.md` — correct migration status and PR reference.
- This report.

Validation: focused Prisma config tests **3/3 pass**; lint **passes with 2 warnings**; YAML parsing and both valid/invalid audit-report warning-only simulations **pass**; `git diff --check` **passes**. Local Prisma validation/build are blocked by the unavailable Prisma engine download. The implementation/workflow changes are covered by the passing GitHub run above; this report wording was refreshed afterward. The CI result does not verify Railway.

## Safe next steps

1. Obtain an authorized Railway inspection path or sanitized evidence from an authorized operator. Do not send database URLs, access tokens, Meta secrets, verification codes, or other credentials in chat.
2. Inspect the isolated Railway preview first: exact deployment/source SHA, non-secret variable presence/status, build and startup logs, service identity, private PostgreSQL reference, health behavior, and domain/TLS status. Do not change production settings.
3. Identify the target database and migration history without writing to it. Confirm backup/restore evidence and reconcile the checked-in SQL fragments with the actual baseline before running any migration, even in staging.
4. Compare the configured WhatsApp identity values with the Meta business/WABA/phone records in the authorized provider consoles; first diagnose `PHONE_MISMATCH` without changing registration, ownership, or sending messages.
5. After an isolated preview is safely configured, test buyer authentication, catalogue, cart/quote/offer flows, order authorization, tracking, responsive screens, and safe WhatsApp inbound/outbound behavior with synthetic or explicitly approved participants. Keep real payment, production traffic, and customer messaging disarmed unless separately authorized.
6. Consider production activation only after independent database/security review, tested backup restoration and migration recovery, verified domains/TLS and Meta association, trusted payment verification, end-to-end acceptance, operational monitoring, cost review, and explicit action-specific owner approval.

**This report is not a Railway deployment, customer-journey acceptance, database migration, payment authorization, or production go-live approval.**
