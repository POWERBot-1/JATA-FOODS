import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  discover: vi.fn(),
  verify: vi.fn(),
  consume: vi.fn(),
  issue: vi.fn(),
  completeStepUp: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
  customerCookieIsSecure: () => true,
}));
vi.mock("@/lib/services/commerce-sessions", () => ({
  issueCommerceSession: mocks.issue,
  completeCommerceSessionStepUp: mocks.completeStepUp,
}));
vi.mock("@/lib/services/customer-oidc-client", () => ({
  discoverCustomerOidcClient: mocks.discover,
  verifyCustomerOidcAuthorizationResponse: mocks.verify,
}));
vi.mock("@/lib/services/customer-oidc-login-transactions", () => ({
  consumeCustomerOidcLoginTransaction: mocks.consume,
}));

import { GET } from "@/app/api/customer/oidc/callback/route";

const CALLBACK = "https://jata.example/api/customer/oidc/callback";
const STATE = "s".repeat(43);
const BINDING = "b".repeat(43);
const SESSION_TOKEN = "t".repeat(43);
const identity = {
  issuer: "https://identity.example.test",
  subject: "immutable-subject-1",
  authenticatedAt: new Date("2026-12-02T11:59:00.000Z"),
};

function callbackRequest(includeSession = true) {
  const cookies = [`jata_customer_oidc_tx=${BINDING}`];
  if (includeSession) cookies.push(`jata_customer_session=${SESSION_TOKEN}`);
  return new NextRequest(`${CALLBACK}?state=${STATE}&code=authorization-code`, {
    headers: { cookie: cookies.join("; ") },
  });
}

describe("customer OIDC callback purpose handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discover.mockResolvedValue({ settings: { redirectUri: CALLBACK } });
    mocks.verify.mockResolvedValue(identity);
    mocks.consume.mockResolvedValue({ nonce: "n".repeat(43), codeVerifier: "v".repeat(64), purpose: "STEP_UP", sessionId: "session_1" });
    mocks.issue.mockResolvedValue({ token: SESSION_TOKEN, expiresAt: new Date("2026-12-02T20:00:00.000Z"), principalId: "principal_1" });
    mocks.completeStepUp.mockResolvedValue({ expiresAt: new Date("2026-12-02T20:00:00.000Z"), authenticatedAt: identity.authenticatedAt });
  });

  it("completes a step-up against the already-presented session without issuing or replacing it", async () => {
    const response = await GET(callbackRequest());
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://jata.example/account");
    expect(mocks.verify).toHaveBeenCalledWith(expect.any(Object), expect.any(URL), expect.objectContaining({ mode: "STEP_UP" }));
    expect(mocks.completeStepUp).toHaveBeenCalledWith({}, {
      sessionId: "session_1",
      sessionToken: SESSION_TOKEN,
      identity,
    });
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(response.cookies.get("jata_customer_session")).toBeUndefined();
    expect(response.cookies.get("jata_customer_oidc_tx")?.value).toBe("");
  });

  it("rejects a step-up callback when the original session cookie is missing", async () => {
    const response = await GET(callbackRequest(false));
    expect(response.status).toBe(401);
    expect(mocks.completeStepUp).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("fails closed if the provider identity does not match the bound session principal", async () => {
    mocks.completeStepUp.mockRejectedValue(new Error("identity mismatch"));
    const response = await GET(callbackRequest());
    expect(response.status).toBe(401);
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(response.cookies.get("jata_customer_session")).toBeUndefined();
  });

  it("keeps ordinary login purpose separate and issues a new session", async () => {
    mocks.consume.mockResolvedValue({ nonce: "n".repeat(43), codeVerifier: "v".repeat(64), purpose: "LOGIN" });
    const response = await GET(callbackRequest(false));
    expect(response.status).toBe(303);
    expect(mocks.verify).toHaveBeenCalledWith(expect.any(Object), expect.any(URL), expect.objectContaining({ mode: "LOGIN" }));
    expect(mocks.issue).toHaveBeenCalledWith({}, {
      issuer: identity.issuer,
      subject: identity.subject,
      verifiedAt: expect.any(Date),
      authenticatedAt: identity.authenticatedAt,
      assurance: "OIDC_VERIFIED",
    }, expect.any(Date));
    expect(mocks.completeStepUp).not.toHaveBeenCalled();
    expect(response.cookies.get("jata_customer_session")?.value).toBe(SESSION_TOKEN);
  });
});
