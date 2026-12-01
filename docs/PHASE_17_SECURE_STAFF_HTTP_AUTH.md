# Phase 17 — secure staff HTTP authentication

## Routes
- `POST /api/staff/auth/login`: JSON email/password/TOTP, strict Origin check, signed client-IP assertion, bounded body, account+IP rate limiting, generic credential failures, server-side session issuance and HttpOnly cookie.
- `POST /api/staff/auth/logout`: strict Origin check, revoke the database session, then clear the cookie.
- `GET /api/staff/session`: resolve cookie against database and return a minimal staff profile. Returned role is presentation data only; every protected server route must resolve the session again and call the server-side permission policy.

## Cookie policy
- Name: `jata_staff_session`
- HttpOnly, SameSite=Lax, Secure when canonical origin is HTTPS
- Path `/api/staff`
- Eight-hour absolute expiry from the session service
- Persist only SHA-256 token digest in the database
- Logout revokes server session before clearing browser cookie

## Request protections
- Mutating routes require exact Origin match against `PUBLIC_BASE_URL`; no wildcard or referer fallback.
- Login requires JSON and a bounded body (16 KiB maximum).
- Client IP is accepted only through a 30-second fresh HMAC-SHA256 assertion from the controlled reverse proxy:
  - `x-jata-client-ip`
  - `x-jata-client-ip-timestamp` (Unix seconds)
  - `x-jata-client-ip-signature` = hex HMAC-SHA256 of `timestamp.ip`
- Secret: `TRUSTED_PROXY_IP_HMAC_SECRET` (minimum 32 bytes).
- Arbitrary `X-Forwarded-For` and `X-Real-IP` are never trusted.
- Login secrets are read server-side only: `AUTH_RATE_LIMIT_PEPPER`, `MFA_ENCRYPTION_KEY_HEX`, `MFA_ENCRYPTION_KEY_VERSION`.

## Deployment prerequisite
The deployment reverse proxy must be configured to strip inbound copies of the three `x-jata-client-ip*` headers, derive the actual peer IP, and inject its own fresh signed assertion. The HMAC secret must be provisioned only in the deployment secret manager and shared securely with that proxy. If this is not configured, login intentionally fails closed with 403. No fallback to an unsigned header is permitted.

## Security boundaries
- No public owner bootstrap or MFA enrolment endpoint is created.
- No owner account is activated and no staff account is promoted.
- No client-supplied role or staff ID is accepted as authority.
- Session endpoint output must not be used as the authorization decision in other endpoints.
- Buyer identity/authentication is a separate future implementation.
- All future protected handlers must use `getVerifiedStaffPrincipal` plus `requireStaffPermission` server-side.
- No production secret provisioning, persistent database migration, provider activation or deployment is included.

## Acceptance checklist
- [ ] Full CI: Prisma, typecheck, lint, tests, production build
- [ ] Integration tests for login success/failure, cookie attributes, logout revocation and session expiry
- [ ] Reverse-proxy HMAC signing contract tested at deployment boundary
- [ ] Independent security review before route exposure
