# Phase 18 — official Meta WhatsApp Business Platform integration

## Provider choice
JATA FOODS uses the official Meta WhatsApp Business Platform Cloud API. The Agent Messenger connector is not the application transport and is not treated as Meta Cloud API authorization. Do not use WhatsApp Web/QR-session automation for the production JATA FOODS customer channel.

## Approved business number
- User-supplied number: `0724317010`
- E.164: `+254724317010`
- This is a configured target only. It is not yet verified as registered to a Meta WhatsApp Business Account or enabled for Cloud API.

## Implemented
- Server-only Meta Graph API template transport. Graph API version, Phone Number ID and access token are runtime configuration; no version or credential is hardcoded.
- Outbound sends are template-only. This avoids exposing free-form sends outside the customer-service window.
- The transport fails closed unless both `WHATSAPP_PROVIDER=meta_cloud_api` and `ENABLE_LIVE_WHATSAPP=true`; the checked-in environment example keeps mock mode and live sending disabled.
- Outbound service requires an active `MessagingConsent` row for the buyer, channel WHATSAPP and exact E.164 destination.
- GET webhook verification uses the Meta verify-token challenge.
- POST webhook verification checks `X-Hub-Signature-256` HMAC-SHA256 against the raw request bytes using the Meta App Secret.
- Request body is streamed with a 3 MB limit. Meta documents webhook retries for failed deliveries for up to seven days and warns that duplicate notifications can occur; exact-payload receipt deduplication is therefore enabled.
- Verified webhook payloads are persisted transactionally as an idempotent receipt and an OutboxEvent. Duplicate exact payloads return HTTP 200 without creating another event.
- Webhook routing checks both the Meta Phone Number ID and the display number against the configured JATA FOODS number.
- Template sends require recorded buyer opt-in; Meta requires opt-in and approved templates for messages outside the customer-service window.
- No public message-send endpoint is exposed. No message is sent by webhook receipt.

## Required secret-manager configuration
- `WHATSAPP_BUSINESS_PHONE_E164=+254724317010`
- `WHATSAPP_CLOUD_API_VERSION=v<supported-version>`
- `WHATSAPP_PHONE_NUMBER_ID` — the ID Meta assigns to the verified number
- `WHATSAPP_ACCESS_TOKEN` — a server-side system-user token with least-privilege WhatsApp messaging permissions
- `WHATSAPP_APP_SECRET` — Meta app secret used for webhook signatures
- `WHATSAPP_VERIFY_TOKEN` — a unique random secret configured identically in the Meta webhook dashboard
- Keep `WHATSAPP_PROVIDER=mock` and `ENABLE_LIVE_WHATSAPP=false` until the owner approves activation after verification.

Never commit any real credential to Git, paste it into chat, or expose it to browser code.

## Meta onboarding still required
1. Confirm the Meta Business Portfolio and WhatsApp Business Account are controlled by JATA FOODS.
2. Add/verify the supplied phone number in WhatsApp Manager. Confirm whether it is currently registered to WhatsApp Business App or another API provider before migration; do not deregister or migrate it without an explicit owner decision.
3. Complete business verification and display-name review if Meta requires them.
4. Obtain the Phone Number ID, WABA ID and a durable system-user access token with `whatsapp_business_messaging` and the minimum additional permissions required for webhooks.
5. Configure the HTTPS callback URL `/api/webhooks/whatsapp` and the same verify token in Meta Developers.
6. Subscribe the app to the WABA webhook `messages` field.
7. Provision the credentials through the deployment secret manager, then test Meta's webhook handshake and a controlled sandbox/test-recipient template.
8. Only after successful tests and explicit owner approval may live WhatsApp sending be enabled.

## Current boundaries
- No Meta account was connected or changed.
- No phone number verification, registration, migration or two-step PIN operation was performed.
- No access token, app secret or verify token was created or stored.
- No production environment variable was changed.
- No WhatsApp message, campaign or notification was sent.
- No marketing broadcast or free-form message route exists.
- The webhook stores verified payloads in the outbox; downstream order/chat workflow processing is a subsequent phase.
- Buyer consent is checked before template sending; opt-out processing and delivery-status reconciliation remain follow-up work.

## Acceptance checklist
- [ ] Prisma schema validation and PostgreSQL CI (`db push`)
- [ ] Establish a complete repository migration baseline before introducing deployable migrations; no partial migration is included
- [ ] Unit tests for raw-body signature and token validation
- [ ] Route integration tests for GET challenge, invalid signature, oversize body, duplicate receipt and transactional outbox persistence
- [ ] Verify the Meta phone-number ID belongs to `+254724317010`
- [ ] Meta business account, number and webhook setup verified
- [ ] Independent security review
- [ ] Explicit owner approval before any production provider activation or live send
