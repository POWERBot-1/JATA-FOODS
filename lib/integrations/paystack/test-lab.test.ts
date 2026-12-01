import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeTestTransaction, newTestReference, paystackTestLabEnabled, reconcileTestVerification, testWebhookReference,
  verifyTestTransaction, verifyTestWebhookSignature, type TestPaymentIntent } from "./test-lab";

const testSecretKey = "sk_test_" + "a".repeat(40);
const webhookSecret = "whsec_" + "b".repeat(40);
const nowSeconds = 1795881600;
const reference = `jata-test-${"a".repeat(48)}`;
const intent: TestPaymentIntent = { orderId: "synthetic-order", reference, transactionAmountMinor: 12345, transactionCurrency: "KES",
  settlementAmountMinor: null, settlementCurrency: null, state: "CREATED" };
const rawBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference, domain: "test", amount: 1 } }));
const signature = (body = rawBody, timestamp = nowSeconds) => createHmac("sha512", webhookSecret).update(`${timestamp}.`).update(body).digest("hex");
const input = () => ({ rawBody, signature: `t=${nowSeconds},v1=whk_synthetic:${signature()}`, legacySignature: null,
  webhookSecret, testSecretKey, nowSeconds });
const verification = (patch: Record<string, unknown> = {}) => ({ status: true, data: { domain: "test", reference, amount: 12345, currency: "KES", status: "success", ...patch } });
function enableLab() {
  for (const [key, value] of Object.entries({ NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", PAYSTACK_TEST_LAB_ENABLED: "true",
    PAYMENT_PROVIDER: "mock", ENABLE_LIVE_PAYMENTS: "false", DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public" })) vi.stubEnv(key, value);
}
afterEach(() => vi.unstubAllEnvs());

describe("Paystack test-lab signatures and reconciliation", () => {
  it("validates multiple timestamped signatures over exact raw bytes", () => {
    const invalid = "0".repeat(128);
    expect(verifyTestWebhookSignature({ ...input(), signature: `t=${nowSeconds},v1=whk_old:${invalid},v1=whk_new:${signature()}` })).toBe(true);
    expect(verifyTestWebhookSignature({ ...input(), rawBody: Buffer.from(rawBody.toString() + " ") })).toBe(false);
    expect(verifyTestWebhookSignature({ ...input(), nowSeconds: nowSeconds + 301 })).toBe(false);
    expect(verifyTestWebhookSignature({ ...input(), nowSeconds: nowSeconds - 301 })).toBe(false);
    expect(verifyTestWebhookSignature({ ...input(), signature: `t=${nowSeconds},t=${nowSeconds},v1=whk_new:${signature()}` })).toBe(false);
    expect(verifyTestWebhookSignature({ ...input(), signature: `t=${nowSeconds},v1=bad:${signature()}` })).toBe(false);
  });
  it("supports legacy test signatures only when the modern header is absent; no downgrade", () => {
    const legacy = createHmac("sha512", testSecretKey).update(rawBody).digest("hex");
    expect(verifyTestWebhookSignature({ ...input(), signature: null, legacySignature: legacy })).toBe(true);
    expect(verifyTestWebhookSignature({ ...input(), signature: "invalid", legacySignature: legacy })).toBe(false);
    expect(verifyTestWebhookSignature({ ...input(), signature: null, legacySignature: legacy, testSecretKey: "sk_live_" + "a".repeat(40) })).toBe(false);
  });
  it("treats a signed event only as a test verification trigger", () => {
    expect(testWebhookReference(rawBody)).toBe(reference);
    expect(() => testWebhookReference(Buffer.from(JSON.stringify({ event: "charge.success", data: { reference, domain: "live" } })))).toThrow();
    expect(() => testWebhookReference(Buffer.from("not JSON"))).toThrow();
  });
  it("checks test domain, reference, amount and transaction currency independently of settlement", () => {
    expect(reconcileTestVerification(intent, verification())).toMatchObject({ state: "TEST_SUCCEEDED", transactionCurrency: "KES", settlementCurrency: null, settlementAmountMinor: null });
    for (const patch of [{ domain: "live" }, { reference: `jata-test-${"b".repeat(48)}` }, { amount: 12344 }, { amount: "12345" }, { currency: "USD" }, { status: "unknown" }]) {
      expect(() => reconcileTestVerification(intent, verification(patch))).toThrow();
    }
    expect(reconcileTestVerification({ ...intent, transactionCurrency: "USD" }, verification({ currency: "USD" })).transactionCurrency).toBe("USD");
    expect(() => reconcileTestVerification({ ...intent, state: "TEST_SUCCEEDED" }, verification({ status: "pending" }))).toThrow();
    expect(reconcileTestVerification({ ...intent, state: "TEST_SUCCEEDED" }, verification({ status: "reversed" })).state).toBe("TEST_REVERSED");
    expect(() => reconcileTestVerification({ ...intent, state: "TEST_REVERSED" }, verification())).toThrow();
  });
  it("generates distinct test-only references", () => {
    expect(newTestReference()).toMatch(/^jata-test-[a-f0-9]{48}$/);
    expect(newTestReference()).not.toBe(newTestReference());
  });
});

describe("Paystack test-only server transport", () => {
  it("fails closed without every lab guard and rejects live keys without touching transport", async () => {
    enableLab(); const fetchImpl = vi.fn();
    expect(paystackTestLabEnabled()).toBe(true);
    await expect(initializeTestTransaction(intent, "buyer@example.invalid", "sk_live_" + "a".repeat(40), fetchImpl)).rejects.toThrow();
    vi.stubEnv("ENABLE_LIVE_PAYMENTS", "true");
    await expect(verifyTestTransaction(intent, testSecretKey, fetchImpl)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("initializes with a persisted reference and fake transport, then verifies from the server", async () => {
    enableLab();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/synthetic" } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(verification()), { status: 200 }));
    const initialized = await initializeTestTransaction(intent, "buyer@example.invalid", testSecretKey, fetchImpl);
    expect(initialized.reference).toBe(reference);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.paystack.co/transaction/initialize");
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ reference, amount: "12345", currency: "KES" });
    expect((await verifyTestTransaction(intent, testSecretKey, fetchImpl)).state).toBe("TEST_SUCCEEDED");
    expect(fetchImpl.mock.calls[1][0]).toBe(`https://api.paystack.co/transaction/verify/${reference}`);
  });
  it("rejects a non-synthetic email and an untrusted authorization URL", async () => {
    enableLab(); const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: true, data: { reference, authorization_url: "https://evil.example/checkout" } }), { status: 200 }));
    await expect(initializeTestTransaction(intent, "real@example.com", testSecretKey, fetchImpl)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(initializeTestTransaction(intent, "buyer@example.invalid", testSecretKey, fetchImpl)).rejects.toThrow();
  });
});
