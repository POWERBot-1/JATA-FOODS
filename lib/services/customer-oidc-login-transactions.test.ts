import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumeCustomerOidcLoginTransaction,
  createCustomerOidcLoginTransaction,
  CustomerOidcTransactionRejectedError,
} from "./customer-oidc-login-transactions";

const now = new Date("2026-12-01T12:00:00.000Z");
const state = "s".repeat(43);
const browserBinding = "b".repeat(43);
const secrets = { nonce: "n".repeat(43), codeVerifier: "v".repeat(64) };
const stepUpSecrets = { ...secrets, purpose: "STEP_UP" as const, sessionId: "session_1" };
const encryptionKey = Buffer.alloc(32, 7).toString("base64url");

function mockDb() {
  const tx = {
    customerOidcLoginTransaction: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ encryptedSecrets: "" }),
    },
  };
  const db = {
    customerOidcLoginTransaction: {
      create: vi.fn().mockResolvedValue({ id: "tx_1" }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  return { db, tx };
}

describe("customer OIDC one-time login transactions", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("stores only hashed state and browser binding with authenticated encryption", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", encryptionKey);
    const { db } = mockDb();
    const result = await createCustomerOidcLoginTransaction(db as never, {
      state, browserBinding, secrets,
    }, now);
    expect(result.expiresAt).toEqual(new Date(now.getTime() + 5 * 60 * 1000));
    const data = db.customerOidcLoginTransaction.create.mock.calls[0][0].data;
    expect(data.stateHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.browserBindingHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.stateHash).not.toBe(state);
    expect(data.browserBindingHash).not.toBe(browserBinding);
    expect(data.encryptedSecrets).toMatch(/^v1\./);
    expect(data.encryptedSecrets).not.toContain(secrets.nonce);
    expect(data.encryptedSecrets).not.toContain(secrets.codeVerifier);
  });

  it("round-trips step-up purpose and binds the transaction to the existing session", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", encryptionKey);
    const { db, tx } = mockDb();
    await createCustomerOidcLoginTransaction(db as never, {
      state, browserBinding, secrets: stepUpSecrets,
    }, now);
    const encrypted = db.customerOidcLoginTransaction.create.mock.calls[0][0].data.encryptedSecrets;
    expect(encrypted).not.toContain("STEP_UP");
    expect(encrypted).not.toContain("session_1");
    tx.customerOidcLoginTransaction.findUnique.mockResolvedValue({ encryptedSecrets: encrypted });
    await expect(consumeCustomerOidcLoginTransaction(db as never, { state, browserBinding }, now))
      .resolves.toEqual(stepUpSecrets);
  });

  it("rejects a step-up transaction without a bound session and a login with a session binding", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", encryptionKey);
    const { db } = mockDb();
    await expect(createCustomerOidcLoginTransaction(db as never, {
      state, browserBinding, secrets: { ...secrets, purpose: "STEP_UP", sessionId: undefined },
    }, now)).rejects.toBeInstanceOf(CustomerOidcTransactionRejectedError);
    await expect(createCustomerOidcLoginTransaction(db as never, {
      state, browserBinding, secrets: { ...secrets, sessionId: "session_1" },
    }, now)).rejects.toBeInstanceOf(CustomerOidcTransactionRejectedError);
  });

  it("atomically consumes a browser-bound unexpired transaction and decrypts its secrets", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", encryptionKey);
    const { db, tx } = mockDb();
    await createCustomerOidcLoginTransaction(db as never, { state, browserBinding, secrets }, now);
    const encrypted = db.customerOidcLoginTransaction.create.mock.calls[0][0].data.encryptedSecrets;
    tx.customerOidcLoginTransaction.findUnique.mockResolvedValue({ encryptedSecrets: encrypted });
    const consumed = await consumeCustomerOidcLoginTransaction(db as never, { state, browserBinding }, now);
    expect(consumed).toEqual(secrets);
    expect(tx.customerOidcLoginTransaction.updateMany).toHaveBeenCalledWith({
      where: {
        stateHash: expect.any(String),
        browserBindingHash: expect.any(String),
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
  });

  it("rejects replay, wrong browser binding, malformed state and expired records", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", encryptionKey);
    const { db, tx } = mockDb();
    tx.customerOidcLoginTransaction.updateMany.mockResolvedValue({ count: 0 });
    expect(await consumeCustomerOidcLoginTransaction(db as never, { state, browserBinding }, now)).toBeNull();
    expect(await consumeCustomerOidcLoginTransaction(db as never, { state, browserBinding: "wrong" }, now)).toBeNull();
    expect(await consumeCustomerOidcLoginTransaction(db as never, { state: "bad", browserBinding }, now)).toBeNull();
    expect(tx.customerOidcLoginTransaction.findUnique).not.toHaveBeenCalled();
  });

  it("fails closed when the encryption key is missing or malformed", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", "");
    const { db } = mockDb();
    await expect(createCustomerOidcLoginTransaction(db as never, { state, browserBinding, secrets }, now))
      .rejects.toBeInstanceOf(CustomerOidcTransactionRejectedError);
    expect(db.customerOidcLoginTransaction.create).not.toHaveBeenCalled();
  });

  it("consumes but rejects corrupted ciphertext rather than returning secrets", async () => {
    vi.stubEnv("CUSTOMER_OIDC_TRANSACTION_ENCRYPTION_KEY", encryptionKey);
    const { db, tx } = mockDb();
    tx.customerOidcLoginTransaction.findUnique.mockResolvedValue({ encryptedSecrets: "v1.bad.bad.bad" });
    await expect(consumeCustomerOidcLoginTransaction(db as never, { state, browserBinding }, now))
      .rejects.toBeInstanceOf(CustomerOidcTransactionRejectedError);
  });
});
