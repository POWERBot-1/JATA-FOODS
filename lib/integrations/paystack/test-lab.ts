import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Isolated test-mode prototype, not a live Paystack integration. There is no
 * public payment route and no production payment or order-state writer here.
 */
export type TestCurrency = "KES" | "USD";
export interface TestPaymentIntent {
  orderId: string;
  reference: string;
  transactionAmountMinor: number;
  transactionCurrency: TestCurrency;
  /** Settlement is independent evidence; never infer it from transaction currency. */
  settlementAmountMinor: null;
  settlementCurrency: null;
  state: "CREATED" | "TEST_PENDING" | "TEST_SUCCEEDED" | "TEST_FAILED" | "TEST_REVERSED";
}

const CI_URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
export function paystackTestLabEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV === "test" && env.JATA_FOODS_ENV === "test" && env.JATA_FOODS_INTEGRATION === "1" &&
    env.PAYSTACK_TEST_LAB_ENABLED === "true" && env.PAYMENT_PROVIDER === "mock" &&
    env.ENABLE_LIVE_PAYMENTS === "false" && env.DATABASE_URL === CI_URL;
}

export function newTestReference(): string { return `jata-test-${randomBytes(24).toString("hex")}`; }
export function validTestReference(reference: unknown): reference is string {
  return typeof reference === "string" && /^jata-test-[a-f0-9]{48}$/.test(reference);
}
function validSecret(secret: string): boolean { return /^sk_test_[A-Za-z0-9]{16,128}$/.test(secret); }
function validAmount(amount: unknown): amount is number { return typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0; }
function validIntent(intent: TestPaymentIntent): boolean {
  return validTestReference(intent.reference) && typeof intent.orderId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(intent.orderId) &&
    validAmount(intent.transactionAmountMinor) && (intent.transactionCurrency === "KES" || intent.transactionCurrency === "USD") &&
    intent.settlementAmountMinor === null && intent.settlementCurrency === null;
}
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export class PaystackTestLabError extends Error {
  constructor() { super("Paystack test lab unavailable or verification failed"); this.name = "PaystackTestLabError"; }
}

/** Validates the response from server-side verification, not the callback/webhook's claim. */
export function reconcileTestVerification(intent: TestPaymentIntent, response: unknown): TestPaymentIntent {
  const root = object(response); const data = object(root?.data);
  if (!validIntent(intent) || root?.status !== true || !data || data.domain !== "test" ||
      data.reference !== intent.reference || data.amount !== intent.transactionAmountMinor || data.currency !== intent.transactionCurrency) {
    throw new PaystackTestLabError();
  }
  let state: TestPaymentIntent["state"];
  switch (data.status) {
    case "success": state = "TEST_SUCCEEDED"; break;
    case "failed": case "abandoned": state = "TEST_FAILED"; break;
    case "reversed": state = "TEST_REVERSED"; break;
    case "pending": case "ongoing": case "processing": case "queued": state = "TEST_PENDING"; break;
    default: throw new PaystackTestLabError();
  }
  // A stale callback must not undo a success or reversal. Only an explicit
  // verified reversal can follow success; this is still test evidence only.
  if ((intent.state === "TEST_REVERSED" && state !== "TEST_REVERSED") ||
      (intent.state === "TEST_SUCCEEDED" && state !== "TEST_SUCCEEDED" && state !== "TEST_REVERSED")) throw new PaystackTestLabError();
  return { ...intent, state, settlementAmountMinor: null, settlementCurrency: null };
}

/**
 * Paystack's current timestamped raw-body HMAC-SHA512. If the new header is
 * present but invalid, do not downgrade to the legacy header. A retried event
 * has a fresh signature; deduplicate by event/body identity, not signature.
 */
export function verifyTestWebhookSignature(input: {
  rawBody: Uint8Array; signature: string | null; legacySignature: string | null;
  webhookSecret: string; testSecretKey: string; nowSeconds: number;
}): boolean {
  if (input.rawBody.byteLength > 1_048_576 || !Number.isSafeInteger(input.nowSeconds) || !validSecret(input.testSecretKey)) return false;
  if (input.signature !== null) {
    if (!/^whsec_[A-Za-z0-9_-]{16,256}$/.test(input.webhookSecret) || input.signature.length > 4096) return false;
    let timestamp: string | null = null; const signatures: string[] = [];
    for (const item of input.signature.split(",")) {
      const index = item.indexOf("="); if (index < 0) continue;
      const key = item.slice(0, index).trim(); const value = item.slice(index + 1).trim();
      if (key === "t") {
        if (timestamp !== null || !/^(0|[1-9]\d{0,11})$/.test(value)) return false;
        timestamp = value;
      } else if (key === "v1") {
        const match = /^(whk_[A-Za-z0-9_-]{1,128}):([a-f0-9]{128})$/.exec(value);
        if (match) signatures.push(match[2]);
      }
    }
    if (timestamp === null || signatures.length === 0 || Math.abs(input.nowSeconds - Number(timestamp)) > 300) return false;
    const expected = createHmac("sha512", input.webhookSecret).update(`${timestamp}.`).update(input.rawBody).digest();
    return signatures.some((hex) => timingSafeEqual(expected, Buffer.from(hex, "hex")));
  }
  if (!input.legacySignature || !/^[a-f0-9]{128}$/.test(input.legacySignature)) return false;
  const expected = createHmac("sha512", input.testSecretKey).update(input.rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(input.legacySignature, "hex"));
}

/** A signed event is only a trigger for server-side verification. */
export function testWebhookReference(rawBody: Uint8Array): string {
  try {
    const root = object(JSON.parse(Buffer.from(rawBody).toString("utf8"))); const data = object(root?.data);
    if (root?.event !== "charge.success" || !validTestReference(data?.reference) || data?.domain !== "test") throw new PaystackTestLabError();
    return data.reference;
  } catch { throw new PaystackTestLabError(); }
}

async function readLimited(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) throw new PaystackTestLabError();
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > 131_072) { await reader.cancel(); throw new PaystackTestLabError(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")); }
  catch { throw new PaystackTestLabError(); }
}

/** Test secret keys, test environment and an explicit injected transport only. */
async function requestTestApi(path: string, secret: string, fetchImpl: typeof fetch, body?: Record<string, unknown>): Promise<unknown> {
  if (!paystackTestLabEnabled() || !validSecret(secret) || typeof fetchImpl !== "function") throw new PaystackTestLabError();
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(`https://api.paystack.co${path}`, {
      method: body ? "POST" : "GET", headers: { authorization: `Bearer ${secret}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), redirect: "error", signal: controller.signal,
    });
    return await readLimited(response);
  } catch { throw new PaystackTestLabError(); }
  finally { clearTimeout(timeout); }
}

/** Caller must commit the unique intent before invoking; unknown outcomes must not be retried with a new reference. */
export async function initializeTestTransaction(intent: TestPaymentIntent, email: string, secret: string, fetchImpl: typeof fetch) {
  if (!validIntent(intent) || intent.state !== "CREATED" || !/^[A-Za-z0-9._+-]{1,64}@example\.invalid$/.test(email)) throw new PaystackTestLabError();
  const result = object(await requestTestApi("/transaction/initialize", secret, fetchImpl, {
    reference: intent.reference, amount: String(intent.transactionAmountMinor), currency: intent.transactionCurrency,
    email, callback_url: "https://example.invalid/paystack-test-callback",
  }));
  const data = object(result?.data);
  let url: URL;
  try { url = new URL(typeof data?.authorization_url === "string" ? data.authorization_url : ""); }
  catch { throw new PaystackTestLabError(); }
  if (result?.status !== true || data?.reference !== intent.reference || url.protocol !== "https:" || url.hostname !== "checkout.paystack.com" || url.port || url.username || url.password) throw new PaystackTestLabError();
  return { reference: intent.reference, authorizationUrl: url.toString() };
}

/** A test-only verification request. The caller reconciles against its stored intent. */
export async function verifyTestTransaction(intent: TestPaymentIntent, secret: string, fetchImpl: typeof fetch): Promise<TestPaymentIntent> {
  if (!validIntent(intent)) throw new PaystackTestLabError();
  const result = await requestTestApi(`/transaction/verify/${encodeURIComponent(intent.reference)}`, secret, fetchImpl);
  return reconcileTestVerification(intent, result);
}
