# WhatsApp Cloud API provisioning runbook — JATA FOODS / JATA ATLAS

**Current mandate:** The owner authorizes controlled activation of the existing number and legitimate customer-initiated conversations, subject to the technical, safety and cost gates in the [current Railway runbook](WHATSAPP_RAILWAY_CONTROLLED_ACTIVATION.md). This document is historical reference where it describes earlier observations; it does not establish current provider state. Do not deregister, disconnect, migrate, re-register or change ownership of the number. Production migrations, live payments, dispatch and unapproved costs remain separately gated. WhatsApp Web automation and unofficial gateways are not used.

## 1. Current observations and boundaries

The owner reports portfolio **JATA ATLAS** (`992070250648990`), WhatsApp account and display name
**Jata Atlas**, number `+254724317010`, and historically phone status **PENDING**. A later owner-reported Meta UI observation says **Registered**; neither observation establishes current connectivity. The number is also reported to be in the WhatsApp
Business mobile app. These are owner observations, not independent proof of Cloud API registration,
eligibility, verification or activation. JATA FOODS is the trading brand; JATA ATLAS is the registered
business name. The business is a sole proprietorship, so the registered proprietor's personal KRA PIN
certificate is the relevant tax identity; do not demand a corporate PIN or publish the PIN, personal
information or certificate images in the repository.

**Do not deregister, delete, disconnect, migrate, re-register or change ownership of the number, remove assets, change a PIN or submit a display-name change.** Identity verification, OTPs, PINs and Meta declarations are owner-only. Controlled deployment, supported webhook setup and legitimate customer-initiated conversations are authorized when the technical, policy and cost gates in the current runbook are met.

## 2. Investigate PENDING without changing the number

`PENDING` alone does not establish its cause or mean the number is connected. The owner should open
the existing phone-number details in WhatsApp Manager and record the exact status and any error code,
then check:

1. Whether the number is registered with this WABA and the Cloud API, or is awaiting a registration step.
2. Whether display-name review is pending, approved or rejected.
3. Whether Meta requests business verification, phone verification, a payment method or another action.
4. Whether an existing WhatsApp Business app, another WABA or another provider affects this number.
5. Whether Meta offers **coexistence** for this exact number, account and region, and which app features,
   chat history, onboarding actions and rollback limitations apply.

These are possibilities to investigate, not diagnosed causes. If the interface is unclear, ask Meta
support using the displayed error code. Do not blindly repeat registration or attempt migration. A
successful registration HTTP response by itself is not evidence of a usable, approved live number.

If Meta actually returns an error, the owner can compare its numeric code with the current
[Meta error reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes/).
For example, `190` concerns invalid/expired authorization, `3`/`10` may indicate permissions,
`133006` indicates a number requires verification before registration, and `133016` indicates a
registration/deregistration attempt limit. These are examples, **not observed errors or diagnoses**.
Do not request the owner's OTP, PIN or token; only the owner may resolve those steps through Meta.

## 3. Protect the number: decision before any cutover

| Decision | What must be checked with Meta | Safety boundary |
| --- | --- | --- |
| Coexistence | Eligibility for this number and WABA; app and API functionality; how existing chats, history sync and rollback work | Do not assume availability, full history transfer or reversibility. The owner must approve the actual onboarding steps. |
| Migration without coexistence | Whether app disconnection/deletion is required; impact on app functionality, existing chats/media, downtime, recovery and any restore limits | Prohibited under the current mandate; do not disconnect, delete or migrate this number. |
| No approved path | Leave the existing app and number unchanged | Cloud API activation remains blocked. |

Meta's [current migration guidance](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/migrate-existing-whatsapp-number-to-a-business-account)
warns that the API-only deletion path loses existing messaging history and prevents use of the number
in the Business app while it remains registered on Cloud API. Meta describes partner-supported
coexistence as retaining app use and history, but the account's eligibility is not known here.

Meta's [coexistence guidance](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users/)
requires a qualified partner/provider and WhatsApp Business app version 2.24.17 or newer. It describes
material feature changes: group chats do not sync to Cloud API; disappearing messages, view-once and
live location are disabled in individual chats; existing app broadcast lists become read-only; companion
devices are unlinked during onboarding. Eligible recent individual history can be synchronized subject
to owner choice. Meta describes a 24-hour window and one-time initiation for contacts and history sync;
its flow skips phone registration because the coexistence number is already registered. Its guidance
also says app-sent echoes must be digested and displayed. Verify current details and rollback with Meta
before deciding; none of those onboarding or synchronization requests has been made here.

**Repository gap:** coexistence's `history`, `smb_app_state_sync`, `smb_message_echoes` and
`account_update` semantics and onboarding/synchronization flow are not implemented. After verifying
its signature, the application isolates each change: only `messages` changes that independently match
both the configured WABA and exact phone ID/display number are processed. A matching STOP is persisted
and suppresses sends even when the same callback includes unsupported or malformed siblings. A
phone-scoped unsupported change is retained for owner review; an unscoped fragment is **redacted**,
counted and blocks new sends pending independent investigation. Explicitly foreign fragments are
excluded and counted, not processed or retained. A callback with no independently matching phone is
still refused. These are conservative single-channel controls, not general tenant isolation or
coexistence support. Coexistence must remain blocked; the outbound switch refuses `coexistence` or
`business_app`. Do not subscribe to unsupported fields or attempt coexistence before implementing and
testing them. Meta documents retries for non-200 deliveries, but those retries have not been observed
through a live callback in this session.

Before considering a destructive path, the owner should independently verify backups/exports and
Meta's current recovery instructions. A backup does not establish that chats can be restored in Cloud
API. This repository cannot determine eligibility or restore app history. Meta's separate
[WABA-to-WABA migration guide](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/support/migrating-phone-numbers-among-solution-partners-programmatically/)
uses `migrate_phone_number=true` for an actual eligible migration between accounts, not as a generic
fix for `PENDING` or app coexistence. Do not set it speculatively, and do not initiate migration.

## 4. Owner checklist: Meta assets and verification

Inspect and reuse existing assets; do not create, replace or remove them merely because a checklist
mentions them. Do not make display-name or legal submissions without approval.

1. **Developer app:** confirm the intended Meta app and record its App ID (`META_APP_ID` is an owner
   reference; the current transport does not read it).
2. **WhatsApp product:** confirm the product is added to that app and inspect its configuration.
3. **Business portfolio:** confirm the app and WhatsApp assets are associated with the owner-controlled
   JATA ATLAS portfolio. The reported portfolio ID is not a WABA ID.
4. **WABA ID:** obtain it from WhatsApp Manager and confirm the account association. Required runtime
   routing value: `WHATSAPP_BUSINESS_ACCOUNT_ID` (aliases `META_WABA_ID`, `WHATSAPP_WABA_ID`).
5. **Phone Number ID:** obtain the numeric ID associated with the intended number; do not substitute
   the E.164 phone number. Set `WHATSAPP_PHONE_NUMBER_ID` (alias `META_PHONE_NUMBER_ID`).
6. **Webhook callback URL:** after a safe deployment with verified public HTTPS, use
   `https://<verified-public-host>/api/webhooks/whatsapp`. The URL is not registered by this branch.
7. **Verify token:** generate a unique 32–256-character URL-safe random token in the owner's secret
   manager; configure the identical value in Meta and `WHATSAPP_VERIFY_TOKEN` (alias `META_VERIFY_TOKEN`).
   Never post its value in chat, logs or Git.
8. **Webhook subscription:** after the operational gates are met, verify the callback and subscribe the app
   to the WABA's `messages` field. Check Meta's actual subscription and handshake results.
9. **Access token:** provision a server-side token with the minimum Meta permissions needed for the
   approved operations (normally `whatsapp_business_messaging` and, where needed,
   `whatsapp_business_management`). Store it as `WHATSAPP_ACCESS_TOKEN`; do not share it in chat.
10. **Display name:** inspect Meta's approval for the existing `Jata Atlas` name. The JATA FOODS brand
    is not permission to submit a change; the owner decides any change and Meta decides approval.
11. **Phone registration:** inspect the existing registration and provider status without re-registering or migrating the number. Meta's [standard registration guidance](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/registration)
    distinguishes adding/verifying a number from API registration; its coexistence flow says to skip
    registration because that number is already registered. Only the owner may approve and complete
    any required registration, OTP or PIN step. Meta documents a 10-request moving 72-hour limit for
    the registration endpoint and error `133016` on exhaustion; never blindly retry.
12. **Business and phone verification:** the owner checks Meta's requirements and decisions and
    personally performs any identity/document/phone verification and legal declarations.

## 5. Runtime configuration and preflight

Set server-side configuration only in the deployment's authorized secret manager.
Do not print, commit or paste secret values. Existing `WHATSAPP_*` names take precedence over aliases.

| Canonical variable | Alias / purpose |
| --- | --- |
| `WHATSAPP_BUSINESS_PHONE_E164` | The owner-approved business number, in E.164 form. |
| `WHATSAPP_PHONE_NUMBER_ID` | `META_PHONE_NUMBER_ID`; exact Meta Phone Number ID for webhook routing and outbound. |
| `WHATSAPP_CLOUD_API_VERSION` | `WHATSAPP_API_VERSION` or `META_API_VERSION`; pin a version currently supported by Meta. |
| `WHATSAPP_ACCESS_TOKEN` | `META_ACCESS_TOKEN` or `WHATSAPP_SYSTEM_USER_TOKEN`; server-only credential. |
| `WHATSAPP_APP_SECRET` | `META_APP_SECRET`; server-only webhook HMAC secret. |
| `WHATSAPP_VERIFY_TOKEN` | `META_VERIFY_TOKEN`; server-only webhook challenge token. |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | Required account routing; `META_WABA_ID` or `WHATSAPP_WABA_ID`. |
| `WHATSAPP_NUMBER_CURRENT_LOCATION` | Owner-asserted `business_app`, `coexistence`, `cloud_api` or `not_on_whatsapp`; not proof of Meta status. |
| `WHATSAPP_WORKER_ENABLED`, `WHATSAPP_WORKER_TOKEN` | Authenticate the **inbound** worker and verify its scheduling and monitoring plan before enabling. |
| `PUBLIC_BASE_URL`, `DATABASE_URL` | Existing server-side origin/authentication and database configuration. Do not expose database credentials. |

Keep `WHATSAPP_PROVIDER=mock`, `ENABLE_LIVE_WHATSAPP=false` and
`WHATSAPP_OUTBOUND_ENABLED=false`. The owner-only outbound endpoint requires all three deliberate
settings (`meta_cloud_api`, `true`, `true`) before it can contact Meta. The additional outbound switch
is new and defaults off; legacy settings alone do not enable this path. Outbound also requires the
approved business number, exact Phone Number ID, WABA ID and `WHATSAPP_NUMBER_CURRENT_LOCATION=cloud_api`; set that location only after the owner has actually verified it. The durable outbound control also defaults to PAUSED. Controlled activation is authorized, but the current technical and operational blockers remain.

The local `npm run whatsapp:preflight` reports missing or malformed canonical names, recognizes the
listed aliases, and does not contact Meta. `business_app`, `coexistence` and `not_on_whatsapp` remain
blocked for sending; coexistence also requires the missing repository synchronization paths. The
preflight unconditionally blocks readiness for incomplete business-scoped user ID handling (below),
even if the configuration shapes and owner gates pass. Owner-only gates may be asserted with
`--assert-gate <gate>` only when actually true, including `number_onboarding_path_confirmed`. Individual
PASS findings are shape/owner assertions, not proof of Meta eligibility, domain reachability, successful
registration, or permission to activate.

## 6. Domain and callback readiness

During this session, both `jatafoods.co.ke` and `www.jatafoods.co.ke` failed DNS lookup while control
hosts resolved. HTTPS for the reported website could therefore not be verified. This does not assess
ownership or payment and may change later. The owner must arrange any necessary DNS/hosting work,
verify public resolution and a valid HTTPS certificate before deployment and webhook configuration. No DNS records have been invented or changed here.

The actual repository callback route is `/api/webhooks/whatsapp`. It handles the GET challenge,
verifies POST HMAC-SHA256 against raw bytes and independently scopes each processed change to the exact
WABA, phone ID and display number. The receipt key hashes the original signed bytes, but the stored
receipt is a scoped projection, not the raw body; foreign/unscoped content is omitted and invalid JSONB
text may be repaired for review. The original signature cannot be reverified from this projection.
Legacy receipts may still contain raw data. Both are sensitive and require access/retention controls.
The application accepts bodies up to 3 MiB; upstream proxy or hosting limits have not
been tested. The existing inbound worker route is `/api/internal/whatsapp-worker`; it requires its own
token, explicit enablement and an approved scheduler. The repository does not establish that a deployed
endpoint is publicly reachable or subscribed at Meta.

## 7. Operations, handoff and safe recovery

- Verified inbound messages and delivery/read/failure statuses are persisted. Duplicate payloads and
  provider event IDs are deduplicated; this is durable replay protection, not a timestamp-freshness
  guarantee. Unknown or unsupported senders with a usable phone are routed to human handoff without
  creating an order. An exact STOP, UNSUBSCRIBE, CANCEL, END or QUIT with a usable sender phone creates
  an indefinite address-level refusal even when the provider ID or timestamp is malformed, or when no
  buyer exists. Later consent changes do not override it; legacy valid inbound STOP records also refuse
  sending. The marker is a deterministic hash of a low-entropy phone number and is **pseudonymous,
  not anonymous**; restrict access and preserve it under any approved retention/backup policy. Other
  wording, voice notes or attachments are not automatically recognized as opt-outs and do not themselves
  block sends; handoff depends on the inbound worker and human review. Re-consent after STOP has no
  implemented override and requires a separately reviewed workflow.
  Meta's [business-scoped user ID guidance](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/)
  requires BSUID support for direct integrations and partners. If Meta omits a phone, this repository
  retains and flags the signed receipt for owner review without inventing an address, but cannot fully
  process BSUID identity, consent, sending or phone-less delivery statuses. **Activation remains blocked**
  until those paths are implemented and tested. Asynchronous change-level errors are likewise flagged.
- The owner-only endpoint `/api/staff/whatsapp/handoffs` lists handoffs and can show bounded details
  or close a reviewed handoff. The list returns only the 25 most recently updated handoffs and detail
  only the 20 most recent messages, with no pagination; older items can be missed and need a separate
  operational solution before activation. A close never sends or enables automation. Existing inbound
  buyer automation remains disabled because verified buyer authority is not available. Owner access
  to handoff lists and details is audited without message bodies or phone numbers. The owner-only
  `/api/staff/whatsapp/unhandled-webhooks` endpoint indexes flagged receipts and returns the stored
  projection for review; it may contain personal data and must not be logged or shared. A phone-less,
  malformed, unsupported, unscoped or sanitized inbound blocks all new outbound sends because it could
  be an opt-out. Unsupported-only scoped receipts have no worker event and are not included in the
  bounded operations receipt sample; the review index still lists them. The owner must inspect and
  resolve every identity and opt-out before explicitly attesting review via POST
  `{ "hash": "<receipt hash>", "confirmedConsentAndIdentityReviewed": true, "revokeAddresses": [] }`.
  If the audit reports `unscopedCount` or `sanitizedCount`, an additional
  `"confirmedRedactedFragmentsReviewed": true` is required: the stored projection cannot show all
  original content, so the owner must independently investigate the missing/repaired fragments before
  attesting. If that investigation is impossible, keep the block and escalate; no provider source of
  the missing data is guaranteed. For each resolved opt-out, provide the independently verified E.164
  address in `revokeAddresses` (up to 20 entries, one per explicit unhandled STOP; repeated addresses
  are permitted). Consent revocation and review are committed together; receipt index/detail views
  are audited without payloads. An address with no existing contact or consent record, or an
  unresolved/over-limit batch, remains blocked for escalation; do not
  fabricate a contact or attest an unresolved opt-out. The owner assertion is not automatic
  BSUID-to-phone verification, and review never grants consent. The request is sensitive and must not
  be logged. No UI for these endpoints is supplied. Existing staff-only dead-letter replay covers
  inbound worker failures. Within a single callback, the worker defers later events from a failed
  sender but continues other senders; the whole outbox item is retried or dead-lettered if any fail.
  A conflicting provider ID is not processed as an unrelated stored message. This does not guarantee
  chronological order across different callbacks or workers.
- The owner-only `POST /api/staff/whatsapp/templates/send` accepts an explicit approved template,
  destination, buyer and `Idempotency-Key`; it requires a trusted origin, an active owner session with
  recent MFA, the three switches, exact consent, and one unambiguous active buyer contact. It does not
  invent content or consent. The key must be reused for the **same** intent, including HTTP retries.
- An intent and append-only attempt audit are committed before one Graph API call. Reusing the key
  returns its prior result and never sends again; owner authorization is rechecked before returning
  a stored result, including after a concurrent uniqueness conflict. A `SENT` result means Meta
  accepted a message ID, not that delivery occurred; inspect the persisted status callback for delivery/read/failure.
- `UNKNOWN` or `IN_PROGRESS_OR_UNKNOWN` means the message may have been accepted. Do **not** retry
  with a new key until the owner reconciles the result with Meta and decides what to do. A 5xx, HTTP
  408, timeout or incomplete 2xx is unknown. HTTP 429 and documented Meta throttling codes 4, 80007,
  130429 and 131056 are flagged as retryable for operator review, with a bounded `Retry-After` when
  provided; no automatic resend is performed. A new, separately authorized intent may be considered
  only after the rejection is understood and any rate-limit delay has passed. Meta may emit `read`
  without a separate `delivered` callback; stored statuses are observed events, not an inferred sequence.
- Audit metadata excludes recipient, message text, provider message ID, token and provider error text;
  internal buyer IDs and receipt hashes are still correlatable/pseudonymous. Inbound bodies, raw
  receipts and provider IDs are stored in operational database records for handling. Production access
  control, retention, backup and privacy review remain prerequisites. The existing data model is scoped
  to one configured business phone, with buyer-specific contact/consent checks; it is not a general
  multi-WABA tenant model. Association between the configured phone ID and WABA must be verified at Meta.
- STOP and send share a PostgreSQL transaction-scoped address lock; an unhandled-inbound boundary uses
  a shared/exclusive advisory lock. The send also locks the owner session, user and MFA rows in a fixed
  order and rechecks authorization before its single network call. While the transaction remains
  healthy, concurrent revocation and pause wait for those locks. Transaction expiry or connection loss
  releases the locks even if a provider request is still unresolved; pause or revocation cannot retract
  that request. Handoff and unhandled-review operations also lock owner authorization rows and recheck
  expiry around lock waits and writes; an in-progress operation that holds those rows orders before a
  later revocation. These checks do not replace production authorization, tenant isolation or database
  privilege enforcement. The default Graph deadline is 10 seconds and webhook ingestion permits a
  20-second transaction; slow callbacks may still fail or be retried. Test evidence is for the disposable local
  PostgreSQL fixture, not hosting/proxy timeouts, production poolers, independent consent-writing paths,
  fleet throughput or Meta latency requirements. Those require independent design and operational review
  before activation.
- Audit entries are appended by these application paths, but the append-only trigger is **review-only**
  SQL, tested on the disposable CI database. It is not a production migration or proof of production
  database privileges. No Prisma schema change or deployable migration is included in this increment.

### Privacy follow-up

A limited scan of selected personal-detail patterns found earlier Git-history exposure. Two affected
public PR comments were deleted, but deletion does not establish removal from Git history, caches or
retention systems, and the scan was not exhaustive. The owner should obtain a privacy/security assessment
and decide any further remediation. Do not rewrite history or make irreversible changes without a
specific authorized decision; never republish the details or certificate images while investigating.

## 8. Controlled acceptance and rollback

After the documented implementation and operational gaps are resolved, use only an owner-approved test participant with genuine consent and, where needed, an approved template. Record the
actual Meta message ID and status callback; do not use customer conversations as fixtures. To stop further sends, use the audited owner pause and disarm the
outbound/live switches and follow the deployment platform's approved change process. In-flight or
unknown sends may still have occurred. Never delete the WABA, account or phone to reset a failure.
