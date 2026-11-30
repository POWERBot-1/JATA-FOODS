# Disposable dual-commerce demonstration

**Synthetic test only; not production commerce, a live storefront, an AI integration, a Meta connection or a payment integration.** Do not deploy, import, adapt, or point this fixture at a persistent database. No production migration, provider activation, real customer message or payment is performed. For the full acceptance and release status, see [DUAL_STOREFRONT_STATUS.md](DUAL_STOREFRONT_STATUS.md).

## What is actually demonstrated

The integration test creates a synthetic buyer, location, products, published standard prices and stock in the application's **existing** PostgreSQL tables. Two test-only adapters accept website-shaped and WhatsApp-shaped tool proposals. They share those rows and write synthetic orders to `CustomerOrder`/`OrderLine`, reservations to `StockLot`/`StockMovement`, pending records to `Payment`, idempotency to `IdempotencyRecord`, and successful-action events to `AuditEvent`. The fixture-only `dual_commerce_demo` schema holds the synthetic tenant, session, membership, catalogue/location bindings, carts, confirmations, order scope and handoffs; it is not a production migration or a second production commerce backend.

One executable test seeds **synthetic tomatoes at KES 125.00/kg** with **10 kg**. The website-shaped adapter creates a confirmed **2 kg / KES 250.00** order; the WhatsApp-shaped adapter creates a confirmed **3 kg / KES 375.00** order. The shared application tables then contain two `AWAITING_PAYMENT` orders, two unverified `PENDING` payments and **5 kg** of remaining stock. These prices and quantities are invented test data, not JATA's catalogue or commitments. A scoped cross-channel order lookup and same-key replay are also exercised. Test records are removed afterward; order numbers in the output are randomly generated and synthetic.

The test represents a sequence of function calls, not a browser or WhatsApp conversation. The customer confirmation is a separate test call with an explicit boolean and short-lived confirmation token; no real customer action is proved. The Meta-shaped interactive list has **no recipient** and is never sent. Search uses bounded deterministic keyword matching, not a model. Comparison reads selected fixture products; there is no recommendation engine. Handoff records a fixture row, not a real staff notification. The synthetic delivery fee and discount are zero; this says nothing about real delivery charges, promotions or delivery availability.

## Safety gate and rerun

Use only a fresh, disposable PostgreSQL 16 instance that you have independently verified, listening on loopback port 5432, with database `jata_foods_ci` and test role/password `ci`/`ci`. The exact target is checked, but **a matching URL, database name and role do not prove the server is disposable**; a proxy or privileged operator can impersonate them. Never reuse a database containing data to keep. `prisma db push`, the tests and their cleanup modify that database. Do not run the tests after installing the separate append-only audit-guard fixture, because normal fixture cleanup deletes its own audit rows. Stopping and discarding the disposable instance is the safest cleanup.

After provisioning and verifying that fresh target, install the repository's dependencies and generate the Prisma client, then run **only on that target**:

```sh
export DATABASE_URL='postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public'
npm run db:generate
npx prisma db push
NODE_ENV=test JATA_FOODS_ENV=test JATA_FOODS_INTEGRATION=1 \
  ENABLE_DUAL_COMMERCE_DEMO=true npm run demo:dual-commerce
```

The demo command refuses any missing test gate or different URL. It runs the single demonstration test; the other integration cases are intentionally skipped by its test-name filter. The normal integration suite, however, **automatically enables its internal test flags** when `JATA_FOODS_INTEGRATION=1` and the exact URL are present, as in CI. Run the whole focused set on the same verified disposable instance with:

```sh
JATA_FOODS_INTEGRATION=1 npx vitest run \
  lib/domain/catalogue-search.test.ts \
  lib/domain/commerce-assistant-tools.test.ts \
  lib/services/commerce-assistant.test.ts \
  lib/services/dual-commerce-demo.test.ts \
  lib/services/dual-commerce-demo.integration.test.ts --reporter=verbose
```

The suite creates `dual_commerce_demo` and may leave that empty schema and a synthetic audit-failure function after the tests. One rollback test temporarily installs a trigger on the application audit table; a killed process could leave it behind. It creates and deletes only its random synthetic fixture records in normal completion. CI discards the entire database. There is no guarantee of cleanup after interruption; do not investigate or remove anything unless the target has been independently verified as disposable.

## Transaction and security scope

- The experiment validates bounded proposals and derives a synthetic principal, tenant, buyer and cart from a hashed fixture session rather than a model-provided tenant or price. Membership and session rows are locked; a test forces revocation to wait for an already authorized operation. The session is only a synthetic bearer, the fixture is effectively one buyer per tenant, and no real identity proofing, role-based permissions, session issuance/recovery, least-privilege production role or application RLS is established.
- Cart versions, one current standard KES price, stock, minimum quantity and confirmation expiry are checked inside serializable transactions. Prices with overlapping current standard rows are refused. The demo accepts whole-unit quantities only, not a complete retail quantity/pack/price policy. No stock is reserved until confirmation.
- Confirmation locks lots in product/FEFO order, deducts available quantity and appends reservation movements and the order/payment/idempotency/audit rows in the same transaction. Tests force two checkouts to overlap on the same locked lot and force a concurrent update after the first item of a multi-item reservation; the loser cannot oversell and the partial reservation rolls back. A same-request replay returns the same order without another deduction; changed intent or a different cart using the same key is refused. Retries apply only to definite serialization/deadlock aborts, not uncertain commits.
- The fixture has **no payment provider or payment-verification authority**. It creates only `PENDING` payments. Lookup and replay reject tampered order/payment status, verification timestamp, currency or amount rather than representing payment as successful. It does not implement verified success, failure, refunds or manual verification. A synthetic pending reservation has no expiry/release job; this is not a complete reservation lifecycle.
- Successful test actions append synthetic audit rows with channel, fixture principal and cart IDs; denied attempts roll back and do not create a durable denial audit. Production append-only enforcement, access controls, retention and monitoring remain unresolved. The fixture connection has elevated privileges and its database-enforced boundaries can be bypassed by an administrator.
- Product/price and stock tests cover specific schedules, not every timing edge, concurrent catalogue insert, expiry, writer, pooler configuration or external system. Nothing here proves production isolation, prevents a privileged writer from bypassing the experiment, or establishes production oversell protection.

`lib/services/commerce-assistant.ts`, the application boundary, intentionally denies **all** calls. The existing anonymous public catalogue is global and is not silently reused as tenant-authorized assistant data. The proposal parser confers no authority, and no production route imports the fixture adapter. Keep the production buyer/cart/order boundaries and Meta/payment switches closed until the security and operational blockers in the status document have been resolved and independently reviewed.
