# Programme consolidation and release blockers

Snapshot: 2026-11-29. This is an integration draft, **not a release approval**. Historical phase documents and their CI snapshots apply to their stated commits only; they do not certify this integrated branch.

## Dependency reconciliation

The checkout started at main `a86ee2b909f2c009b3b67898eaa667a8f4e43605`, containing the standalone README and buyer-contact resolver. Git history inspection showed that the Phase 24 tip contained the Phase 0–16 and 18–22 tips, but not the then-current Phase 17 or Phase 23 tips. Their PRs were stacked rather than independent. The integration branch merges the Phase 17 tip `513be6abbff726a3f5a2166cad8ad29a7a1fa90a`, Phase 23 tip `55c0f61d2ab9110c8113132e50f3db81cab6c423`, then Phase 24 tip `4d0fc7a997438caad3a4480b81b7984ebeaab13b`. In particular this includes the work of PRs #19, #21, #22, #23, #25, #27 and #29 at the inspected tips. The sole textual conflict was in quote conversion: the downstream transaction-client implementation was retained because it also preserves bounded serializable retries for standalone transactions. The independently added main-branch buyer-contact resolver and tests are retained and their Prisma import updated for the generated client.

These merges are **only on the integration branch**. No upstream PR or production branch was merged, and branch ancestry does not prove functional integration. All security, concurrency and release checks below remain mandatory. The Phase 23 document predates its latest owner-only referral and approval restrictions; use the code and tests, not the old permission descriptions, until documentation is reconciled.

## Evidence and status

| Gate | Status | Evidence / next action |
| --- | --- | --- |
| Branch ancestry integration | PASS | Above tips merged locally in dependency order; no independent downstream PR merge. Recheck tips before release. |
| Reproducible installation | NOT TESTED | A `package-lock.json` is included and CI uses `npm ci`; verify clean install in CI. |
| Dependency audit | PASS | Local `npm audit --audit-level=high` after install: 0 vulnerabilities on 2026-11-29. Re-run against the final commit. |
| Lint | PASS | Local `npm run lint`: 0 errors, 2 warnings before the unused import cleanup. Re-run on final commit. |
| Prisma validate/generate, typecheck, tests, build | PASS | PR CI run [46241384698](https://github.com/POWERBot-1/JATA-FOODS/actions/runs/46241384698) passed these steps for head `deffafcfb0f72ec50394585309035b867e1153ef` in the PR merge context. The final exact-head push CI must also pass. Locally, Prisma validation could not download its schema engine from `binaries.prisma.sh`; the local full test run had 21 failed suites due to the missing generated client and 13 suites / 56 tests passed. |
| PostgreSQL integration and existing concurrency tests | PASS | The same PR CI run passed the test suite using PostgreSQL. No PostgreSQL server was available locally. CI uses `prisma db push` against an ephemeral database; it is not a production migration or proof of every required concurrency scenario. |
| Schema migrations and recovery | BLOCKED | No checked-in Prisma migration history in the integrated tree. Design, review and test an upgrade/baseline and restore/rollback plan before any persistent-environment change. Never run CI's destructive schema-push procedure against production. |
| Security review | NOT TESTED | Independent review remains required. In particular, validate authorization and concurrency across merged branches, supplier and driver eligibility, consent/opt-out and idempotency. |
| Official WhatsApp and real-number acceptance | BLOCKED | Ownership, coexistence, WABA and Cloud API configuration have not been verified; no live test on 0724317010 was performed. Inbound processing stores responses; that is not an end-to-end customer messaging demonstration. |
| Payments and financial reconciliation | BLOCKED | Paystack merchant/Till mapping and authorization unverified; sandbox lifecycle and ledgers not demonstrated. |
| Marketing / visual studio and Status | NOT TESTED | No native studio, publishing workflow or visual acceptance demonstrated by this consolidation. Cloud API messaging must not be described as Business App Status publishing. |
| Mobile and desktop visual acceptance | NOT TESTED | No screenshot or accessibility/performance review performed. Current application is not evidence of a complete customer experience. |
| Production operations, legal and food safety | NOT TESTED | Monitoring, tested backups and restoration, incident response, compliance and deployment/rollback acceptance remain open. |
| Final merge and deployment | BLOCKED | All programme acceptance gates and explicit owner authorization are required. No live messaging, charges, supplier commitment, payout, production migration or deployment was performed. |

## Next actions, in dependency order

1. Run the full CI on the exact integration head; investigate and fix failures without bypassing gates. Review the conflict resolution with transaction and concurrent replay tests.
2. Review the entire merged implementation and independent security findings, including differences between current upstream tips and older descendants. Reconcile conflicting phase documentation and duplicated sourcing implementations. Review inventory allocation/eligibility and driver offer concurrency before enabling them.
3. Establish versioned migration discipline, a staging upgrade and recovery test; obtain the required approvals before any production database operation.
4. Implement and test remaining connected supplier, marketplace, inventory, delivery, finance, WhatsApp, management, acquisition and marketing workflows. Review customer-facing visuals on mobile and desktop; preserve truthful product imagery.
5. Verify providers and sandbox flows, operational controls and real-number acceptance only with the owner's explicit authorization. Keep mock providers and live flags disabled until then.

The independent JATA FOODS repository and infrastructure remain separate from JATA AFTERCALL. Any payment arrangement requires a separately reviewed external contract; collection is not evidence of split settlement capability.
