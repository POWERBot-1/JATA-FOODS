> **Mandate update:** Controlled activation of the existing number is authorized subject to unresolved technical and safety gates; earlier blanket separate-activation-approval language below is superseded. See [current acceptance](WHATSAPP_CONTROLLED_ACTIVATION_ACCEPTANCE.md).

# Phase 18 — official Meta WhatsApp Business Platform integration

## Provider choice
The intended provider is the official Meta WhatsApp Business Platform Cloud API; no live connection is established. The Agent Messenger connector is not the application transport and is not treated as Meta Cloud API authorization. Do not use WhatsApp Web/QR-session automation for the production JATA FOODS customer channel.

## Approved business number
- User-supplied number: `0724317010`
- E.164: `+254724317010`
- This is a configured target only. It is not yet verified as registered to a Meta WhatsApp Business Account or enabled for Cloud API.

## Implemented
- Server-only Meta Graph API template transport. Graph API version, Phone Number ID and access token are runtime configuration; no version or credential is hardcoded.
- Outbound sends are template-only. This avoids exposing free-form sends outside the customer-service window.
- The owner-initiated service requires `WHATSAPP_PROVIDER=meta_cloud_api`, `ENABLE_LIVE_WHATSAPP=true` and `WHATSAPP_OUTBOUND_ENABLED=true`, plus the owner-confirmed `cloud_api` number location. The checked-in example keeps these paths disabled.
- Outbound service requires an active `MessagingConsent` row for the buyer, channel WHATSAPP and exact E.164 destination, an unambiguous active contact, and no unreviewed phone-less inbound or recorded STOP.
- GET webhook verification uses the Meta verify-token challenge.
- POST webhook verification checks `X-Hub-Signature-256` HMAC-SHA256 against the raw request bytes using the Meta App Secret.
- Request body is streamed with a 3 MiB application limit. Meta documents webhook retries for failed deliveries for up to seven days and warns that duplicate notifications can occur; exact-payload receipt deduplication is therefore enabled. Hosting limits are unverified.
- Verified webhook payloads are persisted transactionally as an idempotent receipt and an OutboxEvent. Duplicate exact payloads return HTTP 200 without creating another event.
- Webhook routing checks both the Meta Phone Number ID and the display number against the configured JATA FOODS number.
- Template sends require recorded buyer opt-in; Meta requires opt-in and approved templates for messages outside the customer-service window.
- The send endpoint is owner-authenticated, not public. No message is sent by webhook receipt. Coexistence synchronization and full business-scoped user ID support are not implemented and block activation.

## Required secret-manager configuration
- `WHATSAPP_BUSINESS_PHONE_E164=+254724317010`
- `WHATSAPP_CLOUD_API_VERSION=v<supported-version>`
- `WHATSAPP_PHONE_NUMBER_ID` — the ID Meta assigns to the verified number
- `WHATSAPP_ACCESS_TOKEN` — a server-side system-user token with least-privilege WhatsApp messaging permissions
- `WHATSAPP_APP_SECRET` — Meta app secret used for webhook signatures
- `WHATSAPP_VERIFY_TOKEN` — a unique random secret configured identically in the Meta webhook dashboard
- Keep `WHATSAPP_PROVIDER=mock`, `ENABLE_LIVE_WHATSAPP=false` and `WHATSAPP_OUTBOUND_ENABLED=false` until the implementation gaps and operational safety gates are resolved.

Never commit any real credential to Git, paste it into chat, or expose it to browser code.

## Meta onboarding still required
1. Confirm the Meta Business Portfolio and WhatsApp Business Account are controlled by JATA FOODS.
2. Inspect the supplied phone number in WhatsApp Manager and confirm its actual registration/location. Do not add, verify, deregister or migrate it without an explicit owner-approved path.
3. Complete business verification and display-name review if Meta requires them.
4. Obtain the Phone Number ID, WABA ID and a durable system-user access token with `whatsapp_business_messaging` and the minimum additional permissions required for webhooks.
5. Only after an approved deployment and verified HTTPS, configure callback `/api/webhooks/whatsapp` and the verify token in Meta Developers with separate owner approval.
6. After separate approval, subscribe the app to the WABA webhook `messages` field; unsupported coexistence fields require additional implementation first.
7. After the gaps are resolved and the owner approves, provision credentials through the deployment secret manager, then test Meta's webhook handshake and a controlled sandbox/test-recipient template.
8. Only after successful tests and explicit owner approval may live WhatsApp sending be enabled.

## Current boundaries
- No Meta account was connected or changed.
- No phone number verification, registration, migration or two-step PIN operation was performed.
- No access token, app secret or verify token was created or stored.
- No production environment variable was changed.
- No WhatsApp message, campaign or notification was sent.
- No marketing broadcast or free-form message route exists.
- Verified webhook payloads are persisted and queued for inbound handoff processing; buyer-scoped automation remains disabled.
- Consent and STOP revocation are checked before owner-initiated template sending. Delivery statuses are persisted as events; no production activation or live reconciliation test has occurred.
- The owner-only outbound and handoff endpoints require a verified recent-MFA session; outbound additionally requires three explicit switches. See the current provisioning runbook for scope and limitations.

## Acceptance checklist
- [ ] Prisma schema validation and PostgreSQL CI (`db push`)
- [ ] Establish a complete repository migration baseline before introducing deployable migrations; no partial migration is included
- [ ] Unit tests for raw-body signature and token validation
- [ ] Route integration tests for GET challenge, invalid signature, oversize body, duplicate receipt and transactional outbox persistence
- [ ] Verify the Meta phone-number ID belongs to `+254724317010`
- [ ] Meta business account, number and webhook setup verified
- [ ] Independent security review
- [ ] Explicit owner approval before any production provider activation or live send

## Increment 27 — business identity boundary and provisioning preflight

### Identity

The Meta Business Portfolio belongs to the registered business, and the trading brand is not a legal entity:

| Role | Value | Where it may appear |
| --- | --- | --- |
| Registered legal identity (portfolio legal name) | **JATA ATLAS** | Meta business verification, portfolio legal name, payment/profile fields |
| Trading / operating brand | **JATA FOODS** | Display name candidates, storefront copy, message templates |
| Proprietor | Registered proprietor; personal details are intentionally omitted | Portfolio admin, identity verification |

JATA FOODS must never be entered as a separately registered company, and a portfolio must not be created
"for JATA FOODS" as though it were the legal person. Where Meta asks for the registered business name, the
answer is JATA ATLAS.

### Evidence

Business verification is judged against **JATA ATLAS's own** registration documents (Business Name
Certificate of Registration and the business's KRA PIN certificate). A certificate naming a different taxpayer
does not support the submission and must not be uploaded; the correct document set is a precondition, not a
workaround.

The owner supplied a registration certificate and the registered proprietor's KRA PIN certificate for
assessment. JATA ATLAS is a sole proprietorship: the proprietor's personal KRA PIN is the correct tax
identity for this business structure, not an unrelated third party's, and no corporate PIN should be
requested. Keep the personal PIN, personal details and certificate images out of public files and Git.
Only the owner may submit documents to Meta.

### Preflight

`lib/integrations/whatsapp/provisioning-preflight.ts` judges whether a supplied configuration is *eligible*
— shape checks on the number, Phone Number ID, API version, token, app secret and verify token, plus the
number-migration state and the safety switches. `npm run whatsapp:preflight` prints the verdict with remedies
and reports the shape of each value, never its content.

Boundaries this preflight deliberately keeps:

- **A PASS is not a statement about Meta.** It cannot confirm that a WABA, number or business exists, and it
  does not claim compatibility. Only Meta's own responses can do that.
- **Number eligibility is never asserted.** Whether the number is free of other WABAs and able to receive an
  OTP is not measurable without contacting Meta.
- **Owner gates are `HUMAN`, not `PASS`.** Portfolio ownership, business verification, terms acceptance, OTP
  and display-name approval cannot be satisfied by configuration and are never inferred from a green run.
- **Business-scoped user ID support remains blocked.** Owner assertions cannot substitute for the missing identity, consent and status implementation. This is a preflight-only finding, not a runtime kill switch; keep outbound disarmed.
- **Live sending armed before the gates is a blocking fault**, not a warning.
- **A number still on the WhatsApp Business mobile app blocks readiness until the path is confirmed.**
  Coexistence eligibility and any migration effects must be checked with Meta; do not delete or disconnect
  the app without explicit owner approval.
