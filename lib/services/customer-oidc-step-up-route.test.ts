import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  trustedOrigin: vi.fn(),
  resolveIp: vi.fn(),
  resolveSession: vi.fn(),
  consumeRateLimit: vi.fn(),
  loadConfig: vi.fn(),
  discover: vi.fn(),
  createAuthorizationUrl: vi.fn(),
  createTransaction: vi.fn(),
  randomState: vi.fn(),
  randomNonce: vi.fn(),
  randomCodeVerifier: vi.fn(),
  cookieSecure: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("openid-client", () => ({
  randomState: mocks.randomState,
  randomNonce: mocks.randomNonce,
  randomPKCECodeVerifier: mocks.randomCodeVerifier,
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
  hasTrustedCustomerOrigin: mocks.trustedOrigin,
  customerCookieIsSecure: mocks.cookieSecure,
}));
vi.mock("@/lib/services/staff-http-auth", () => ({ resolveSignedClientIp: mocks.resolveIp }));
vi.mock("@/lib/services/customer-oidc-rate-limit", () => ({ consumeCustomerOidcStartRateLimit: mocks.consumeRateLimit }));
vi.mock("@/lib/services/customer-oidc-config", () => ({ loadCustomerOidcConfig: mocks.loadConfig }));
vi.mock("@/lib/services/customer-oidc-client", () => ({
  discoverCustomerOidcClient: mocks.discover,
  createCustomerOidcAuthorizationUrl: mocks.createAuthorizationUrl,
}));
vi.mock("@/lib/services/customer-oidc-login-transactions", () => ({ createCustomerOidcLoginTransaction: mocks.createTransaction }));
vi.mock("@/lib/services/commerce-sessions", () => ({ resolveCommerceSession: mocks.resolveSession }));

import { POST } from "@/app/api/customer/oidc/step-up/route";

const ORIGIN = "https://jata.example";
const STATE = "s".repeat(43);
const NONCE = "n".repeat(43);
const CODE_VERIFIER = "v".repeat(64);
const AUTHORIZATION_URL = new URL("https://identity.example/authorize?state=opaque");
const EXPIRES_AT = new Date("2026-12-02T12:05:00.000Z");

function request(withSession = true) {
  return new NextRequest(`${ORIGIN}/api/customer/oidc/step-up`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      ...(withSession ? { cookie: "jata_customer_session=opaque-session-token" } : {}),
    },
  });
}

describe("customer OIDC step-up start route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trustedOrigin.mockReturnValue(true);
    mocks.resolveIp.mockReturnValue("192.0.2.10");
    mocks.resolveSession.mockResolvedValue({ id: "session_1", principalId: "principal_1" });
    mocks.consumeRateLimit.mockResolvedValue(true);
    mocks.loadConfig.mockReturnValue({ issuer: "https://identity.example" });
    mocks.discover.mockResolvedValue({ client: {}, settings: {} });
    mocks.createAuthorizationUrl.mockResolvedValue(AUTHORIZATION_URL);
    mocks.createTransaction.mockResolvedValue({ expiresAt: EXPIRES_AT });
    mocks.randomState.mockReturnValue(STATE);
    mocks.randomNonce.mockReturnValue(NONCE);
    mocks.randomCodeVerifier.mockReturnValue(CODE_VERIFIER);
    mocks.cookieSecure.mockReturnValue(true);
  });

  it("rejects an untrusted origin before resolving the session or creating a transaction", async () => {
    mocks.trustedOrigin.mockReturnValue(false);
    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(mocks.resolveSession).not.toHaveBeenCalled();
    expect(mocks.createTransaction).not.toHaveBeenCalled();
  });

  it("requires a trusted client IP and a live existing session before rate limiting", async () => {
    mocks.resolveIp.mockReturnValue(null);
    expect((await POST(request())).status).toBe(403);
    expect(mocks.resolveSession).not.toHaveBeenCalled();

    mocks.resolveIp.mockReturnValue("192.0.2.10");
    mocks.resolveSession.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it("fails closed when the OIDC provider is disabled or the start rate limit is exhausted", async () => {
    mocks.loadConfig.mockReturnValueOnce(null);
    expect((await POST(request())).status).toBe(503);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();

    mocks.consumeRateLimit.mockResolvedValueOnce(false);
    expect((await POST(request())).status).toBe(429);
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it("creates a session-bound one-shot step-up transaction and redirects to a fresh provider authentication", async () => {
    const response = await POST(request());
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(AUTHORIZATION_URL.href);
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith({}, "192.0.2.10");
    expect(mocks.createTransaction).toHaveBeenCalledWith({}, expect.objectContaining({
      state: STATE,
      secrets: { nonce: NONCE, codeVerifier: CODE_VERIFIER, purpose: "STEP_UP", sessionId: "session_1" },
    }));
    expect(mocks.createAuthorizationUrl).toHaveBeenCalledWith(expect.any(Object), {
      state: STATE, nonce: NONCE, codeVerifier: CODE_VERIFIER, mode: "STEP_UP",
    });
    expect(response.cookies.get("jata_customer_oidc_tx")?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.cookies.get("jata_customer_oidc_tx")?.httpOnly).toBe(true);
    expect(response.cookies.get("jata_customer_oidc_tx")?.secure).toBe(true);
    expect(response.cookies.get("jata_customer_oidc_tx")?.path).toBe("/api/customer/oidc");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("does not expose provider or persistence failures to the browser", async () => {
    mocks.discover.mockRejectedValue(new Error("provider details must remain private"));
    const response = await POST(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual({ started: false, message: "Secure customer verification is temporarily unavailable." });
    expect(JSON.stringify(body)).not.toContain("provider details");
  });
});
