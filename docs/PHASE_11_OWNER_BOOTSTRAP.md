# Phase 11 — initial owner bootstrap foundation

## Objective
Create a one-time, fail-closed path to establish the first JATA FOODS OWNER account without self-service role elevation or an AI-controlled owner action.

## Implemented
- A singleton `OwnerBootstrapState` record stores the one-time completion marker and owner reference.
- `StaffUser.passwordHash` stores only the existing scrypt password hash; plaintext passwords are never persisted.
- The bootstrap service requires a server-supplied secret-manager token of at least 32 bytes and compares it with `timingSafeEqual`.
- Owner creation, singleton marker and audit event are one Serializable PostgreSQL transaction.
- The initial owner is always `PENDING`, with MFA enforced. The service does not issue a session, mark the account ACTIVE, enrol MFA or grant browser access.
- Repeated and conflicting bootstrap attempts fail closed.
- Integration tests target the disposable PostgreSQL CI database only.

## Secret configuration
`.env.example` lists placeholders for `OWNER_BOOTSTRAP_TOKEN`, `AUTH_RATE_LIMIT_PEPPER`, `MFA_ENCRYPTION_KEY_HEX` and `MFA_ENCRYPTION_KEY_VERSION`. These are names/placeholders only. Real values must be unique, generated securely, injected through a managed secret store and never committed.

## Explicit exclusions
- No public HTTP bootstrap endpoint or public setup page.
- No login, logout, MFA enrolment/challenge, recovery, staff invitation or activation route.
- No persistent database migration generation/application.
- No production secret provisioning, production database access, live WhatsApp, payments, supplier activation or deployment.

## Acceptance
Require Prisma validation/generation, TypeScript, lint, all unit tests, PostgreSQL integration tests and production build to pass in GitHub Actions. Review the schema diff and transaction behavior before merging.
