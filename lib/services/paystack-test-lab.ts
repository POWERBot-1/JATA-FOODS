import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { newTestReference, paystackTestLabEnabled, PaystackTestLabError, reconcileTestVerification,
  testWebhookReference, validTestReference, verifyTestTransaction, verifyTestWebhookSignature,
  type TestCurrency, type TestPaymentIntent } from "../integrations/paystack/test-lab";

// Dedicated synthetic records, never Payment or CustomerOrder status. Not a
// production ledger, buyer-authorization boundary or migration strategy.
export const TEST_INTENT_SCOPE = "paystack.test-lab.intent.v1";
export const TEST_REFERENCE_SCOPE = "paystack.test-lab.reference.v1";
export const TEST_WEBHOOK_SCOPE = "paystack.test-lab.webhook.v1";
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const unique = (scope: string, key: string) => ({ scope_key: { scope, key } });

async function verifyDisposable(tx: Prisma.TransactionClient) {
  if (!paystackTestLabEnabled()) throw new PaystackTestLabError();
  const rows = await tx.$queryRaw<Array<{ name: string; role: string; dir: string; port: number; address: string }>>`
    SELECT current_database() AS name, current_user AS role, current_setting('data_directory') AS dir,
      inet_server_port() AS port, inet_server_addr()::text AS address`;
  const expectedDir = process.env.GITHUB_ACTIONS === "true" ? "/var/lib/postgresql/data" : `${process.cwd()}/node_modules/.lab/main`;
  if (rows.length !== 1 || rows[0].name !== "jata_foods_ci" || rows[0].role !== "ci" || rows[0].port !== 5432 ||
      (process.env.GITHUB_ACTIONS !== "true" && rows[0].address !== "127.0.0.1/32") || rows[0].dir !== expectedDir) throw new PaystackTestLabError();
}

function amountMinor(total: Prisma.Decimal): number {
  const scaled = total.mul(100);
  if (!scaled.isInteger()) throw new PaystackTestLabError();
  const result = Number(scaled.toString());
  if (!Number.isSafeInteger(result) || result <= 0) throw new PaystackTestLabError();
  return result;
}
function currency(value: string): TestCurrency {
  if (value !== "KES" && value !== "USD") throw new PaystackTestLabError();
  return value;
}
function storedIntent(response: Prisma.JsonValue | null): TestPaymentIntent {
  if (!response || typeof response !== "object" || Array.isArray(response) || typeof response.orderId !== "string" ||
      !validTestReference(response.reference) || typeof response.transactionAmountMinor !== "number" ||
      !Number.isSafeInteger(response.transactionAmountMinor) || response.transactionAmountMinor <= 0 ||
      (response.transactionCurrency !== "KES" && response.transactionCurrency !== "USD") ||
      response.settlementCurrency !== null || response.settlementAmountMinor !== null ||
      !["CREATED", "TEST_PENDING", "TEST_SUCCEEDED", "TEST_FAILED", "TEST_REVERSED"].includes(String(response.state))) throw new PaystackTestLabError();
  return response as unknown as TestPaymentIntent;
}

/** Create one synthetic intent per key using the order's stored amount/currency. */
export async function createPaystackTestIntent(db: PrismaClient, input: { orderId: string; idempotencyKey: string }): Promise<TestPaymentIntent> {
  if (!paystackTestLabEnabled() || !/^[A-Za-z0-9_-]{1,128}$/.test(input.orderId) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey)) throw new PaystackTestLabError();
  const key = digest(input.idempotencyKey);
  return db.$transaction(async (tx) => {
    await verifyDisposable(tx);
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`PAYSTACK_TEST_INTENT:${key}`}, 0)) IS NULL`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CustomerOrder" WHERE "id" = ${input.orderId} FOR SHARE`);
    const order = await tx.customerOrder.findUnique({ where: { id: input.orderId }, select: { total: true, currency: true } });
    if (!order) throw new PaystackTestLabError();
    const transactionAmountMinor = amountMinor(order.total); const transactionCurrency = currency(order.currency);
    const requestHash = digest(JSON.stringify([input.orderId, transactionAmountMinor, transactionCurrency]));
    const existing = await tx.idempotencyRecord.findUnique({ where: unique(TEST_INTENT_SCOPE, key) });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new PaystackTestLabError();
      return storedIntent(existing.response);
    }
    const reference = newTestReference();
    const intent: TestPaymentIntent = { orderId: input.orderId, reference, transactionAmountMinor, transactionCurrency,
      settlementAmountMinor: null, settlementCurrency: null, state: "CREATED" };
    await tx.idempotencyRecord.create({ data: { scope: TEST_INTENT_SCOPE, key, requestHash, response: intent as unknown as Prisma.InputJsonValue } });
    await tx.idempotencyRecord.create({ data: { scope: TEST_REFERENCE_SCOPE, key: reference, requestHash: key } });
    return intent;
  });
}

async function readIntent(db: PrismaClient, reference: string): Promise<TestPaymentIntent> {
  if (!paystackTestLabEnabled() || !validTestReference(reference)) throw new PaystackTestLabError();
  return db.$transaction(async (tx) => {
    await verifyDisposable(tx);
    const mapping = await tx.idempotencyRecord.findUnique({ where: unique(TEST_REFERENCE_SCOPE, reference) });
    if (!mapping) throw new PaystackTestLabError();
    const record = await tx.idempotencyRecord.findUnique({ where: unique(TEST_INTENT_SCOPE, mapping.requestHash) });
    const intent = storedIntent(record?.response ?? null);
    if (intent.reference !== reference) throw new PaystackTestLabError();
    return intent;
  });
}

async function saveVerifiedTestIntent(db: PrismaClient, verified: TestPaymentIntent, webhookHash: string | null) {
  return db.$transaction(async (tx) => {
    await verifyDisposable(tx);
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`PAYSTACK_TEST_REF:${verified.reference}`}, 0)) IS NULL`);
    const mapping = await tx.idempotencyRecord.findUnique({ where: unique(TEST_REFERENCE_SCOPE, verified.reference) });
    if (!mapping) throw new PaystackTestLabError();
    const record = await tx.idempotencyRecord.findUnique({ where: unique(TEST_INTENT_SCOPE, mapping.requestHash) });
    const previous = storedIntent(record?.response ?? null);
    if (previous.reference !== verified.reference || previous.orderId !== verified.orderId ||
        previous.transactionAmountMinor !== verified.transactionAmountMinor || previous.transactionCurrency !== verified.transactionCurrency) throw new PaystackTestLabError();
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CustomerOrder" WHERE "id" = ${previous.orderId} FOR SHARE`);
    const order = await tx.customerOrder.findUnique({ where: { id: previous.orderId }, select: { total: true, currency: true } });
    if (!order || amountMinor(order.total) !== previous.transactionAmountMinor || currency(order.currency) !== previous.transactionCurrency) throw new PaystackTestLabError();
    if (webhookHash) {
      const seen = await tx.idempotencyRecord.findUnique({ where: unique(TEST_WEBHOOK_SCOPE, webhookHash) });
      if (seen) {
        if (seen.requestHash !== previous.reference) throw new PaystackTestLabError();
        return { intent: previous, duplicate: true };
      }
    }
    // Revalidate transition under the lock, including out-of-order callbacks.
    if (verified.state === "CREATED") throw new PaystackTestLabError();
    const next = reconcileTestVerification(previous, { status: true, data: {
      domain: "test", reference: verified.reference, amount: verified.transactionAmountMinor,
      currency: verified.transactionCurrency,
      status: { TEST_SUCCEEDED: "success", TEST_FAILED: "failed", TEST_PENDING: "pending", TEST_REVERSED: "reversed" }[verified.state],
    } });
    await tx.idempotencyRecord.update({ where: unique(TEST_INTENT_SCOPE, mapping.requestHash), data: { response: next as unknown as Prisma.InputJsonValue } });
    if (webhookHash) await tx.idempotencyRecord.create({ data: { scope: TEST_WEBHOOK_SCOPE, key: webhookHash, requestHash: verified.reference } });
    return { intent: next, duplicate: false };
  });
}

/** Callback provides a reference only. The test provider must be queried server-side. */
export async function handlePaystackTestCallback(db: PrismaClient, reference: string, secret: string, fetchImpl: typeof fetch) {
  const intent = await readIntent(db, reference);
  const verified = await verifyTestTransaction(intent, secret, fetchImpl);
  return saveVerifiedTestIntent(db, verified, null);
}

/** Signed test webhook is only a trigger; verify with the test provider before recording it. */
export async function handlePaystackTestWebhook(db: PrismaClient, input: {
  rawBody: Uint8Array; signature: string | null; legacySignature: string | null; webhookSecret: string;
  testSecretKey: string; nowSeconds: number; fetchImpl: typeof fetch;
}) {
  if (!paystackTestLabEnabled() || !verifyTestWebhookSignature(input)) throw new PaystackTestLabError();
  const reference = testWebhookReference(input.rawBody);
  const intent = await readIntent(db, reference);
  const verified = await verifyTestTransaction(intent, input.testSecretKey, input.fetchImpl);
  return saveVerifiedTestIntent(db, verified, digest(input.rawBody));
}
