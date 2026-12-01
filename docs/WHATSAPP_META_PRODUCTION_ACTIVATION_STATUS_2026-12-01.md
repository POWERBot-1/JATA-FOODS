# WhatsApp production activation status — 2026-12-01

Repository: `POWERBot-1/JATA-FOODS`  
Branch: `arena/15631e31-jata-foods`  
Pull request: [#30](https://github.com/POWERBot-1/JATA-FOODS/pull/30) — OPEN / DRAFT

## Latest owner-reported Meta state

The following values were transcribed from the owner's Meta Developer dashboard during this session. They are owner-reported UI observations, not independently queried through the Graph API.

| Field | Current observation |
| --- | --- |
| Business / WABA display name | Jata Atlas |
| WABA ID | `1577507910876637` |
| Business phone | `+254724317010` |
| Phone Number ID | `1410689095470986` |
| Phone registration status | **Registered** (Meta UI) |
| Webhook status | Owner reports the dashboard says “Webhook is on” |
| Callback URL / verify token | Not confirmed saved; the latest screen shared showed both fields blank |
| App publication | Not confirmed; dashboard previously warned production webhook events require a published app |
| Payment method | Not confirmed |
| Successful API send / inbound delivery | Not demonstrated |
| Business verification / display-name approval | Not confirmed |

The latest **Registered** observation supersedes earlier repository notes that described the number as PENDING or unregistered. It does not establish successful production messaging, webhook delivery, business verification, or payment configuration.

## Code already present on this PR branch

- `GET /api/webhooks/whatsapp` implements the Meta webhook challenge using a server-side verify token.
- `POST /api/webhooks/whatsapp` verifies the raw-body `X-Hub-Signature-256`, checks the configured Phone Number ID and business number, and persists verified receipts/outbox events transactionally.
- Duplicate payload receipts are handled idempotently.
- Inbound consent/opt-out processing and a separately authenticated worker route exist.
- Outbound sending remains disabled by default. `lib/services/send-consented-whatsapp-template.ts` is the owner-authenticated, consent-checked, idempotent application path and calls the Graph API transport in `lib/integrations/whatsapp/graph-api.ts` when its independent live switches and number-location gate are satisfied. The older `sendWhatsAppTemplate` helper in `lib/integrations/whatsapp/cloud-api.ts` remains a disabled stub and is not that service's transport. Code presence and passing synthetic tests do not prove production configuration, Meta acceptance, delivery reconciliation or operational readiness.
- The branch's activation checklist explicitly requires independent review and an owner-approved activation decision.

## Production blockers — fail closed

1. **No deployed application origin.** The owner confirmed the backend has not been deployed. GitHub Actions CI does not host the Next.js webhook route.
2. **No verified callback endpoint.** Until a production HTTPS origin exists, Meta cannot reach `/api/webhooks/whatsapp`. Do not enter a guessed URL.
3. **Webhook handshake not proven.** “Webhook is on” is not sufficient evidence that the callback URL is saved, the GET challenge succeeds, and the app is subscribed to the WABA `messages` field.
4. **App publication not proven.** The owner must inspect the current app status and Meta's publication/review requirements after the backend is ready.
5. **Credential provisioning not proven.** A durable least-privilege server-side access token, app secret, verify token, Phone Number ID, API version and worker secret must be provisioned through the selected host's secret manager. Never place them in Git, issues, logs or chat.
6. **Worker scheduling and monitoring not proven.** The inbound outbox worker is disabled by default and needs a secure, approved scheduler, bounded cadence, monitoring and failure handling.
7. **Business-scoped identity / coexistence gaps remain.** The current implementation is single-number oriented and does not implement all coexistence history, app-state and message-echo synchronization. Do not disconnect, deregister, migrate, or enable coexistence for the number until Meta's exact supported path and consequences are confirmed and the missing flows are implemented.
8. **Outbound activation is not ready.** The current high-level send function is a deliberate disabled stub. Consent, approved template, durable idempotency, delivery reconciliation, operational monitoring and independent security review must be completed before any live send.
9. **Payment is not approved by this record.** WhatsApp charges and payment-method setup are separate from advertising. No payment method may be added and no chargeable business-initiated message sent without explicit approval of the cost.

## Approved execution order

1. Continue implementation and review on this PR branch; preserve PR #30 OPEN/DRAFT.
2. Complete code-path audit, tests and CI for webhook, inbound processing, worker and outbound boundaries. Keep all live switches off.
3. Select and provision a production hosting environment with a verified HTTPS origin and a database connection plan compatible with this application's Prisma/PostgreSQL usage. Do not assume Vercel; no host is selected by this document.
4. Provision secrets only in the chosen host's secret manager. Keep `WHATSAPP_PROVIDER=mock`, `ENABLE_LIVE_WHATSAPP=false`, `WHATSAPP_OUTBOUND_ENABLED=false`, and `WHATSAPP_WORKER_ENABLED=false` until their respective gates are approved.
5. Deploy only after the owner approves the exact host, domain, environment, database and release plan. A deployment is a separate operation from a GitHub commit.
6. Configure Meta's callback as `https://<verified-host>/api/webhooks/whatsapp` only after deployment. Configure the same randomly generated verify token in Meta and the host secret manager. Verify the GET challenge and subscribe only the supported `messages` field.
7. Verify a controlled inbound test using an owner-controlled, consented test recipient and inspect durable receipt/outbox processing. Do not use customer contacts.
8. Complete independent security/privacy review, Meta app publication/business verification as required, and outbound operational acceptance.
9. Obtain separate explicit approval for payment setup and any chargeable test. Obtain explicit approval for enabling live outbound messaging and the worker scheduler.
10. Report PASS / FAIL / BLOCKED / NOT TESTED with exact evidence. Never call the channel live based only on number registration.

## Current release decision

**BLOCKED — not production activated.** Meta number registration is reported as Registered, but no deployed callback, successful handshake, inbound delivery, app publication, worker operation, or outbound send has been demonstrated. Keep PR #30 OPEN / DRAFT and all production switches disabled.
