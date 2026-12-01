# Phase 19 — WhatsApp inbox event normalization

## Objective
Establish a deterministic, provider-neutral boundary between signature-verified Meta webhook receipts and the future durable buyer inbox/order conversation processor.

## Implemented in this phase branch
- Normalize inbound text messages, interactive button replies and list replies.
- Normalize sent, delivered, read and failed delivery-status events.
- Normalize Kenyan/international WhatsApp sender IDs to E.164 only when the provider supplies a valid digits-only identifier.
- Bound message text and profile-name lengths.
- Recognize only exact opt-out commands (STOP, UNSUBSCRIBE, CANCEL, END, QUIT); ordinary sentences containing those words are not opt-out commands.
- Ignore malformed individual events without rejecting otherwise valid events in the same webhook.
- Keep normalization pure: it does not mutate consent, create orders, send replies or perform database writes.
- Add unit tests for supported event types, malformed timestamps, bounded text and exact opt-out intent.
- Persist normalized inbound messages and append-only delivery-status events atomically with the verified webhook receipt and outbox event.
- Enforce provider message idempotency and status-event deduplication with database unique constraints.
- Persist exact opt-out intent as a signal for the consent/handoff processor; this slice does not infer a buyer or silently mutate consent.

## Security and business rules
- This module must only receive payloads after Phase 18 signature, phone-number ID and display-number verification.
- Never use sender phone number alone to merge buyer accounts where more than one active BuyerContact matches.
- Exact opt-out commands are persisted and revoke all matching WhatsApp consent records for the sender address in the same database transaction, including when a number is shared across buyer accounts.
- A separate global outbound send guard must still reject revoked addresses at queue/dispatch time; this is a release gate.
- An inbound message is not an order acceptance. Quote conversion still requires authenticated buyer identity, quote ownership, valid quote state and explicit acceptance through the existing conversion service.
- Delivery-status events describe message transport only; they must never mutate order fulfilment or payment state.
- No live provider activation, Meta number migration, message send, production migration or deployment is included.

## Validation still required
- Full CI on this branch: Prisma validation/generation, disposable PostgreSQL schema sync, TypeScript, lint, tests and production build.
- Worker leases/retries/dead-letter processing, strict buyer identity resolution, global outbound consent guard, staff handoff and status reconciliation remain subsequent implementation gates.
- Independent security review and explicit owner approval remain mandatory before customer-facing activation.


## Additional safety gates implemented
- Outbound template dispatch now requires an exact GRANTED consent record and rejects a destination if any WhatsApp consent record for that E.164 address is REVOKED.
- Buyer identity resolution returns a buyer only when exactly one active contact belongs to an ACTIVE buyer; unmatched and shared-number senders remain unlinked for staff review.
- These checks do not yet constitute a conversation processor, staff handoff workflow, or queued worker.
