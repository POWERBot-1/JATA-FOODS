# Phase 8 — authentication cryptographic primitives

## Implemented
- Password hashing and verification using Node.js scrypt with N=32768, r=8, p=1, 16-byte random salt and 64-byte derived key. The encoded hash records its parameters for future migration.
- Password input is bounded to 12–1024 UTF-8 bytes.
- TOTP secret generation using 160 bits of cryptographically secure randomness and RFC 4648 base32 encoding.
- RFC 6238-compatible TOTP using HMAC-SHA1, six digits, 30-second period and a ±1-step verification window.
- MFA secret encryption using AES-256-GCM with random 96-bit IV, authentication tag and explicit key-version envelope.
- Tests cover password success/failure, RFC 6238 vector, TOTP verification, generated secret format, encryption/decryption, wrong key/version and tampering.

## Deployment requirements
- Provide a dedicated 32-byte encryption key from a managed secret store, not from source control, database rows, client input or logs.
- Maintain a key-version registry and a documented rotation/re-encryption procedure before storing production MFA credentials.
- Use TLS and strict rate limiting for password and TOTP verification.
- Add account-level throttling, lockout/backoff and security event audit records before any login route is exposed.
- Ensure TOTP replay prevention by atomically recording the last accepted time-step per credential; this is not yet implemented.
- Use generic login errors and avoid account enumeration.
- Add backup-code generation/storage/recovery only with hashed one-time codes and owner-approved recovery controls.

## Critical limitations
These are cryptographic primitives only. No login, password enrollment/change/reset, MFA enrollment/confirmation, TOTP replay protection, rate limiting, account lockout, recovery, key manager, cookie/session route or owner bootstrap is implemented. Do not expose these functions directly to browser clients or call them with untrusted key material. The TOTP verifier must be combined with atomic replay protection and throttling before production use.

No live provider or persistent database was changed.
