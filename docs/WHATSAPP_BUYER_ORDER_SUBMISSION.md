# WhatsApp buyer order submission

**Status: draft; disposable-database validation only; default OFF; not deployed; production activation BLOCKED.**
Requires `SHARED_COMMERCE_CHANNELS_ENABLED=true` **and** `WHATSAPP_ORDER_SUBMISSION_ENABLED=true`. Both stay `false` everywhere except tests until an independent security review and explicit owner approval.

## Flow (deterministic, no free text interpretation)

1. Buyer builds the cart on the website (WhatsApp still cannot `ADD`, manage sites/members, quote, or approve).
2. `CHECKOUT [site#]` – read-only server review: lines, server prices, total, site, and a server-issued 8-hex confirmation code bound to cart id+version, site, lines, quantities, prices, fulfilment mode and total.
3. `CONFIRM [site#] <CODE>` – recomputes everything; if anything differs (price, cart, site, stock) the code no longer matches and **no order is placed**.

Site numbers are the 1-based position of the buyer's active sites ordered by label,id (stable, bounded to 20). With several active sites the number is required. The message can never carry a price, total, buyer/tenant/product/site ID or role; such text is an unsupported command (staff handoff).

## Authority (fail closed)

- Verified, unrevoked `CommerceWhatsAppIdentity` (not future-verified) → `CommercePrincipal` (ACTIVE, CUSTOMER, locked FOR SHARE) → **exactly one** eligible `BuyerMembership` (ACTIVE, approved with approval ref, not revoked/suspended/expired, active tenant+buyer). Eligibility is counted *before* capability, so a second eligible tenant is ambiguous even if only one grants `ORDER_SUBMIT`. The locked membership must grant `ORDER_SUBMIT`.
- Any failure (also a revocation committed mid-transaction) → handoff `BUYER_AUTHORITY_UNAVAILABLE`/`WHATSAPP_*`; no order, cart unchanged.
- Consent: address-level opt-out wins; any REVOKED consent for the address or no GRANTED consent for the resolved buyer refuses. Checked inside the same per-address advisory-locked SERIALIZABLE transaction as the order write.

### Finding fixed: stale-snapshot consent race
The inbound transaction is SERIALIZABLE; its snapshot is taken by the first statement (the advisory-lock query), *before* waiting on the lock. A STOP that committed while the order waited was therefore invisible to plain reads and an order could be created after revocation. The consent check now row-locks (`FOR SHARE`) the address's consent rows, so a post-snapshot revocation raises SQLSTATE 40001; the processor now retries `P2010/40001` as well as `P2034`, and the retry sees the revocation. Covered by the "STOP racing CONFIRM" test.

## Server-side validation
Single catalogue path (`listBuyerMarketplaceProductsForLockedScope` with a `productIds` filter): ACTIVE product, valid KES buyer-or-standard price, published source. Quantity > 0, ≥ price minimum, ≤3 dp, line count ≤ 40. A line is `JATA_STOCK` only if eligible JATA lots cover the quantity, else `SUPPLIER_DIRECT` if an approved supplier offer is published, else refused. Money uses `Prisma.Decimal` (HALF_UP to 2 dp); delivery fee and discount are fixed at 0 (no fee schedule exists). Site must be an active site of the resolved buyer.

## Order states
- Submission creates a `CustomerOrder` in **`PENDING_APPROVAL`** (user-facing: "PENDING APPROVAL – awaiting JATA review"). "Received/accepted" means JATA recorded the request; it is **not** approval, confirmation, payment, stock allocation or dispatch. Moving it on is a staff-only transition outside this change.
- A replay returns the same order ("Order already received").

## Idempotency, replay, concurrency, rollback
- Key = provider message id, namespaced `sha256(channel,tenant,principal,key)`, stored in `IdempotencyRecord` scope `buyer.order.submit.v1` with a request hash binding tenant, principal, buyer, site and code. Same key with different content → `IDEMPOTENCY_CONFLICT`. Order number is derived deterministically from the key (`JAT-W-…` / `JAT-S-…`), so the unique constraint is a second guard.
- Webhook duplicate: `processedAt` guard; crash replay: committed idempotency row returns the stored order. Cart row `FOR UPDATE`, per-sender advisory lock, SERIALIZABLE with bounded retry. WhatsApp×2 + website racing on one cart create exactly one order.
- All business refusals occur **before the first write**. Any later failure propagates, rolling back order, lines, idempotency row, cart change and audit event; the inbound message stays unprocessed. The cart row is emptied and version-bumped rather than set `CHECKED_OUT` (see migrations).
- Audit: `AuditEvent BUYER_ORDER_SUBMITTED` (channel, tenant, principal, membership, total, line count; no phone number or token).

## Explicitly not done
No payment initiation/verification, Paystack, outbound Meta send/outbox event, stock reservation or decrement, supplier procurement, dispatch/delivery, approval, member/site management, or reservation. The same service backs the website (`submitBuyerCartOrder`, `reviewBuyerCartOrder`); no website HTTP route was added.

## Migrations
**No migration is required** and none is included. Uses existing tables only. Notes for review: `BuyerCart` has `@@unique([tenantId, principalId, status])`, so a second `CHECKED_OUT` cart per principal would violate it; hence the empty-and-bump approach. A production design may want a `cartId`/`sourceChannel`/`idempotencyKey` on `CustomerOrder` and a dedicated idempotency table with retention; that needs a reviewed migration and was not done. Test DB is `prisma db push` on disposable PostgreSQL 16 only.

## Tests
`lib/services/whatsapp-order-submission.integration.test.ts` (disposable DB): happy path and no side effects; duplicate/replayed webhooks; concurrency; price tampering (message text, stale review, changed server price, buyer-specific price); invalid products/quantities/empty cart; site selection; 13 identity/membership defects; ambiguous tenant; flags; consent absence/revocation/foreign-buyer consent/opt-out/STOP race; cross-tenant isolation and key namespacing; rollback; buyer-only privileges; website parity. Unit tests in `commerce-channel.test.ts` and `customer-buyer-order-submission.test.ts`.

## Remaining blockers
Independent security review; owner approval; production migration/RLS/role design; consent/retention operations; real Meta test-recipient validation; staff approval workflow for `PENDING_APPROVAL`; outbound transport/templates (none sent); delivery fee schedule; customer-visible order status wording review.
