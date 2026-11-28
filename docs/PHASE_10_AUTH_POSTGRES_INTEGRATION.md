# Phase 10 — authentication PostgreSQL integration coverage

## Scope
This phase validates the database concurrency guarantees introduced in the authentication primitives. It does not expose authentication routes or enable staff login.

## Covered scenarios
- Concurrent requests attempt to consume one TOTP moving counter; exactly one conditional update may succeed.
- Failed authentication attempts reach the configured five-attempt threshold and enter a 15-minute lockout.
- A new attempt after the lock window and rolling window expire starts a fresh bucket.
- Concurrent PostgreSQL upserts preserve every failed-attempt increment without lost updates.
- Integration identities and test-only encryption placeholders are disposable; no real user, IP or credential data is used.

## Validation
The tests run only when `JATA_FOODS_INTEGRATION=1` and are intended for the disposable PostgreSQL 16 service in GitHub Actions. CI must pass before this phase is accepted.

## Security boundary
- No production database migration or database connection is used.
- No login, MFA enrolment, password reset, recovery, owner bootstrap, staff invitation, browser cookie, CSRF or origin-validation route is implemented.
- No secrets are committed. `AUTH_RATE_LIMIT_PEPPER` and MFA encryption keys must be supplied from a managed secret store before runtime use.
- All feature flags remain OFF. Production messaging, charges, payouts, supplier commitments and deployment remain owner-approval gated.
