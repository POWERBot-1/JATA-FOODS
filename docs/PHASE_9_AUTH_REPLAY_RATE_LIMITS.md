# Phase 9 — authentication replay and rate-limit persistence

## Scope
This phase adds server-side persistence primitives only. It does not create a login route or activate staff authentication.

## TOTP replay prevention
- `matchTotpCounter` returns the exact RFC 6238 30-second moving counter that matched the submitted six-digit code.
- `StaffMfaCredential.lastAcceptedTotpStep` records the latest accepted counter.
- `consumeTotpCounter` uses one conditional database update: the credential must be verified/enabled and the incoming counter must be greater than the stored counter (or no counter has yet been accepted).
- Concurrent submissions of the same counter cannot both update the same credential row successfully.
- The caller must verify the code cryptographically first, then consume the returned counter. Never accept a counter supplied by a client.

## Rate limiting
- `AuthRateLimitBucket` stores HMAC-SHA256 digests, not raw account identifiers or IP addresses.
- Account and IP identities use separate HMAC scopes and should each be checked before password verification.
- The PostgreSQL upsert is atomic and uses a 15-minute rolling bucket, five failed attempts, then a 15-minute lockout.
- On successful authentication, clear the corresponding account and IP buckets.
- Configure `AUTH_RATE_LIMIT_PEPPER` as a dedicated secret of at least 32 bytes. Do not reuse the session secret or MFA encryption key.
- Add a retention job before production use; expired rows are not automatically purged in this phase.

## Validation and limitations
- Unit/service-contract tests are included.
- Disposable-PostgreSQL concurrency tests remain outstanding; CI must pass before this phase is accepted.
- No login, MFA enrolment, password reset, recovery, cookie, CSRF, owner bootstrap, invitation, or production configuration route is implemented.
- No production migration or database was modified. CI schema push is restricted to its disposable PostgreSQL service.
- All runtime features remain inactive until later reviewed phases and explicit owner approval.
