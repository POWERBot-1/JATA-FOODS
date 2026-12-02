import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock("./supplier-intake-rate-limit", () => ({
  consumeSupplierIntakeRateLimit: mocks.consume,
}));

import { consumeCustomerOidcStartRateLimit } from "./customer-oidc-rate-limit";

describe("customer OIDC start rate limit", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses a dedicated HMAC key and a bounded hashed IP bucket", async () => {
    vi.stubEnv("CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER", "oidc-rate-pepper-012345678901234567890123456789");
    mocks.consume.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    expect(await consumeCustomerOidcStartRateLimit({} as never, "192.0.2.10")).toBe(true);
    const input = mocks.consume.mock.calls[0][1];
    expect(input.keyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(input.keyHash).not.toContain("192.0.2.10");
  });

  it("fails closed for invalid IPs or missing/short dedicated pepper", async () => {
    vi.stubEnv("CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER", "");
    expect(await consumeCustomerOidcStartRateLimit({} as never, "192.0.2.10")).toBe(false);
    vi.stubEnv("CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER", "too-short");
    expect(await consumeCustomerOidcStartRateLimit({} as never, "not-an-ip")).toBe(false);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it("propagates a denied bucket as a false result", async () => {
    vi.stubEnv("CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER", "oidc-rate-pepper-012345678901234567890123456789");
    mocks.consume.mockResolvedValue({ allowed: false, retryAfterSeconds: 900 });
    expect(await consumeCustomerOidcStartRateLimit({} as never, "192.0.2.11")).toBe(false);
  });
});
