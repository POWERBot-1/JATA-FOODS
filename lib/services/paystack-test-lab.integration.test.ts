import { createHash, createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDbClient } from "../db";
import { initializeTestTransaction } from "../integrations/paystack/test-lab";
import { createPaystackTestIntent, handlePaystackTestCallback, handlePaystackTestWebhook,
  TEST_INTENT_SCOPE, TEST_REFERENCE_SCOPE, TEST_WEBHOOK_SCOPE } from "./paystack-test-lab";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const run = `paytest_${randomUUID().replaceAll("-", "")}`;
const buyerId = `${run}_buyer`, siteId = `${run}_site`, kesOrderId = `${run}_kes`, usdOrderId = `${run}_usd`;
const keys = [`${run}_kes_key`, `${run}_usd_key`, `${run}_changed_key`];
const refs: string[] = []; const webhookHashes: string[] = [];
const secret = "sk_test_" + "a".repeat(40), webhookSecret = "whsec_" + "b".repeat(40);
let verifiedDisposable = false;
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
async function verifyDisposable() {
  const rows = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number; address: string }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir,
      inet_server_port() AS port, inet_server_addr()::text AS address`;
  const expected = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (rows.length !== 1 || rows[0].name !== "jata_foods_ci" || rows[0].role !== "ci" || rows[0].dir !== expected || rows[0].port !== 5432 ||
      (process.env.GITHUB_ACTIONS !== "true" && rows[0].address !== "127.0.0.1/32")) throw new Error("Not the disposable Paystack test database");
}
const result = (reference: string, amount: number, currency: string, status = "success") => ({ status: true, data: { domain: "test", reference, amount, currency, status } });
const fetchVerify = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

describe.skipIf(!enabled)("Paystack test-only lab on verified disposable PostgreSQL", () => {
  beforeAll(async () => {
    await verifyDisposable(); verifiedDisposable = true;
    vi.stubEnv("JATA_FOODS_ENV", "test"); vi.stubEnv("PAYSTACK_TEST_LAB_ENABLED", "true");
    vi.stubEnv("PAYMENT_PROVIDER", "mock"); vi.stubEnv("ENABLE_LIVE_PAYMENTS", "false");
    await db.buyer.create({ data: { id: buyerId, legalName: "Synthetic buyer", businessType: "TEST", status: "ACTIVE" } });
    await db.deliverySite.create({ data: { id: siteId, buyerId, label: "Synthetic", county: "TEST", locality: "TEST", addressText: "TEST" } });
    for (const [id, currency, amount] of [[kesOrderId, "KES", "123.45"], [usdOrderId, "USD", "25.00"]]) {
      await db.customerOrder.create({ data: { id, orderNumber: id, buyerId, deliverySiteId: siteId, currency, subtotal: amount, total: amount } });
    }
  });
  afterAll(async () => {
    if (verifiedDisposable) {
      await verifyDisposable();
      await db.idempotencyRecord.deleteMany({ where: { OR: [
        { scope: TEST_INTENT_SCOPE, key: { in: keys.map(sha) } },
        { scope: TEST_REFERENCE_SCOPE, key: { in: refs } },
        { scope: TEST_WEBHOOK_SCOPE, key: { in: webhookHashes } },
      ] } });
      await db.customerOrder.deleteMany({ where: { id: { in: [kesOrderId, usdOrderId] } } });
      await db.deliverySite.deleteMany({ where: { id: siteId } });
      await db.buyer.deleteMany({ where: { id: buyerId } });
    }
    vi.unstubAllEnvs(); await db.$disconnect();
  });
  it("converges concurrent creation by intent key and initializes only a fake test transport", async () => {
    const input = { orderId: kesOrderId, idempotencyKey: keys[0] };
    const [first, second] = await Promise.all([createPaystackTestIntent(db, input), createPaystackTestIntent(db, input)]);
    refs.push(first.reference); expect(first).toEqual(second);
    expect(first).toMatchObject({ transactionAmountMinor: 12345, transactionCurrency: "KES", settlementCurrency: null, settlementAmountMinor: null, state: "CREATED" });
    expect(await db.idempotencyRecord.count({ where: { scope: TEST_INTENT_SCOPE, key: sha(keys[0]) } })).toBe(1);
    const fakeFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: true, data: { reference: first.reference,
      authorization_url: "https://checkout.paystack.com/synthetic" } }), { status: 200 }));
    expect((await initializeTestTransaction(first, "buyer@example.invalid", secret, fakeFetch)).reference).toBe(first.reference);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });
  it("verifies a signed webhook server-side, persists one test event and never marks an order paid", async () => {
    const intent = await createPaystackTestIntent(db, { orderId: kesOrderId, idempotencyKey: keys[0] });
    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { domain: "test", reference: intent.reference, amount: 999 } }));
    webhookHashes.push(sha(body)); const t = Math.floor(Date.now() / 1000);
    const sign = (timestamp: number) => `t=${timestamp},v1=whk_fake:${createHmac("sha512", webhookSecret).update(`${timestamp}.`).update(body).digest("hex")}`;
    const fetchImpl = fetchVerify(result(intent.reference, 12345, "KES"));
    const base = { rawBody: body, legacySignature: null, webhookSecret, testSecretKey: secret, fetchImpl };
    const first = await handlePaystackTestWebhook(db, { ...base, signature: sign(t), nowSeconds: t });
    const replay = await handlePaystackTestWebhook(db, { ...base, signature: sign(t + 1), nowSeconds: t + 1 });
    expect(first).toMatchObject({ duplicate: false, intent: { state: "TEST_SUCCEEDED", settlementCurrency: null } });
    expect(replay).toMatchObject({ duplicate: true, intent: { state: "TEST_SUCCEEDED" } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await db.payment.count({ where: { orderId: kesOrderId } })).toBe(0);
    expect((await db.customerOrder.findUniqueOrThrow({ where: { id: kesOrderId } })).status).toBe("DRAFT");
  });
  it("verifies a USD callback without inferring a USD settlement or conversion", async () => {
    const intent = await createPaystackTestIntent(db, { orderId: usdOrderId, idempotencyKey: keys[1] }); refs.push(intent.reference);
    const fetchImpl = fetchVerify(result(intent.reference, 2500, "USD"));
    const outcome = await handlePaystackTestCallback(db, intent.reference, secret, fetchImpl);
    expect(outcome.intent).toMatchObject({ state: "TEST_SUCCEEDED", transactionCurrency: "USD", transactionAmountMinor: 2500, settlementCurrency: null, settlementAmountMinor: null });
    const stored = await db.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: TEST_INTENT_SCOPE, key: sha(keys[1]) } } });
    expect(stored.response).toMatchObject({ transactionCurrency: "USD", settlementCurrency: null });
    expect(await db.payment.count({ where: { orderId: usdOrderId } })).toBe(0);
  });
  it("refuses forged signatures, wrong verification amount/currency, and changed orders", async () => {
    const intent = await createPaystackTestIntent(db, { orderId: usdOrderId, idempotencyKey: keys[2] }); refs.push(intent.reference);
    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: intent.reference, domain: "test" } }));
    const fakeFetch = fetchVerify(result(intent.reference, 2500, "USD"));
    await expect(handlePaystackTestWebhook(db, { rawBody: body, signature: "invalid", legacySignature: null, webhookSecret, testSecretKey: secret,
      nowSeconds: Math.floor(Date.now() / 1000), fetchImpl: fakeFetch })).rejects.toThrow();
    expect(fakeFetch).not.toHaveBeenCalled();
    await expect(handlePaystackTestCallback(db, intent.reference, secret, fetchVerify(result(intent.reference, 2501, "USD")))).rejects.toThrow();
    await expect(handlePaystackTestCallback(db, intent.reference, secret, fetchVerify(result(intent.reference, 2500, "KES")))).rejects.toThrow();
    await db.customerOrder.update({ where: { id: usdOrderId }, data: { total: "26.00" } });
    try { await expect(handlePaystackTestCallback(db, intent.reference, secret, fakeFetch)).rejects.toThrow(); }
    finally { await db.customerOrder.update({ where: { id: usdOrderId }, data: { total: "25.00" } }); }
    expect(await db.payment.count({ where: { orderId: usdOrderId } })).toBe(0);
  });
});
