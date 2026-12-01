# WhatsApp activation observations — historical record

See the current [controlled Railway activation runbook](WHATSAPP_RAILWAY_CONTROLLED_ACTIVATION.md) and [acceptance report](WHATSAPP_CONTROLLED_ACTIVATION_ACCEPTANCE.md). The owner has since authorized controlled activation of the existing number and legitimate customer-initiated conversations; prior language requiring another blanket activation/deployment approval is superseded. Separate approval remains required for production database migrations, live payments, physical dispatch and unapproved costs. The number must not be deregistered, disconnected, migrated, re-registered or transferred.

## Owner-reported Meta observations

The owner reported business/display name **Jata Atlas**, phone `+254724317010`, Phone Number ID `1410689095470986`, WABA ID `1577507910876637` and Meta UI status **Registered**. These are owner observations, not an independent Graph API verification. The owner also reported a dashboard saying “Webhook is on”; a previously shared screen showed the callback URL and verify-token fields blank. Current saved configuration, app publication, business verification, display-name approval, payment method, successful API send and inbound delivery were not independently established. The Registered observation supersedes earlier PENDING notes, but does not prove messaging works.

## Current boundary

The branch contains a challenge endpoint, signed account/phone-scoped webhook ingestion, deduplication, opt-out handling, inbound-only worker, owner-consent template path, an owner/MFA outbound pause and a bounded operations sample. The high-level `sendWhatsAppTemplate` helper remains a disabled stub; the separate consent-checked service can call the Graph transport only after all its explicit gates. The worker does not reply or create authenticated orders. Provider acceptance is not delivery.

Railway project/service state, actual deployment and HTTPS origin, current costs, database schema, Meta challenge and subscriptions, worker scheduling, real inbound/outbound delivery, complete customer ordering and provider payment capabilities remain unverified. **Overall NOT LIVE.** Keep PR #30 OPEN/DRAFT and preserve the existing number. Do not claim that code, CI, a reported Registered status, a switch or a deployment proves production operation.
