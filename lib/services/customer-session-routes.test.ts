import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  revoke: vi.fn(),
  trustedOrigin: vi.fn(),
  secureCookie: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/services/commerce-sessions", () => ({
  resolveCommerceSession: mocks.resolve,
  revokeCommerceSession: mocks.revoke,
}));
vi.mock("@/lib/services/customer-http-auth", () => ({
  CUSTOMER_SESSION_COOKIE: "jata_customer_session",
  hasTrustedCustomerOrigin: mocks.trustedOrigin,
  customerCookieIsSecure: mocks.secureCookie,
}));

import { GET } from "@/app/api/customer/session/route";
import { POST } from "@/app/api/customer/logout/route";

describe("customer session HTTP lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trustedOrigin.mockReturnValue(true);
    mocks.secureCookie.mockReturnValue(true);
    mocks.resolve.mockResolvedValue(null);
    mocks.revoke.mockResolvedValue(undefined);
  });

  it("reports unauthenticated without disclosing session or principal data", async () => {
    const response = await GET(new NextRequest("https://foods.example/api/customer/session"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ authenticated: false });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("returns only bounded session assurance metadata for a valid cookie", async () => {
    mocks.resolve.mockResolvedValue({
      id: "internal-session-id",
      principalId: "internal-principal-id",
      authenticatedAt: new Date(),
      expiresAt: new Date("2026-12-02T10:00:00.000Z"),
      assurance: "OIDC_VERIFIED",
    });
    const request = new NextRequest("https://foods.example/api/customer/session", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    });
    const response = await GET(request);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      authenticated: true,
      expiresAt: "2026-12-02T10:00:00.000Z",
      assurance: "OIDC_VERIFIED",
      stepUpSatisfied: true,
    });
    expect(JSON.stringify(body)).not.toContain("principalId");
  });

  it("reports step-up as unsatisfied when the provider authentication is stale", async () => {
    mocks.resolve.mockResolvedValue({
      id: "internal-session-id",
      principalId: "internal-principal-id",
      authenticatedAt: new Date(Date.now() - 5 * 60 * 1000 - 1),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      assurance: "OIDC_VERIFIED",
    });
    const response = await GET(new NextRequest("https://foods.example/api/customer/session", {
      headers: { cookie: "jata_customer_session=opaque-token" },
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ authenticated: true, stepUpSatisfied: false });
  });

  it("fails closed when session storage is unavailable", async () => {
    mocks.resolve.mockRejectedValue(new Error("database unavailable"));
    const response = await GET(new NextRequest("https://foods.example/api/customer/session"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ authenticated: false });
  });

  it("rejects logout without a trusted same-origin request", async () => {
    mocks.trustedOrigin.mockReturnValue(false);
    const response = await POST(new NextRequest("https://foods.example/api/customer/logout", { method: "POST" }));
    expect(response.status).toBe(403);
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it("revokes only the presented session and clears its cookie", async () => {
    const request = new NextRequest("https://foods.example/api/customer/logout", {
      method: "POST",
      headers: {
        origin: "https://foods.example",
        cookie: "jata_customer_session=opaque-token",
      },
    });
    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(mocks.revoke).toHaveBeenCalledWith({}, "opaque-token");
    expect(response.cookies.get("jata_customer_session")?.value).toBe("");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("does not report successful server logout when revocation fails", async () => {
    mocks.revoke.mockRejectedValue(new Error("database unavailable"));
    const response = await POST(new NextRequest("https://foods.example/api/customer/logout", {
      method: "POST",
      headers: { origin: "https://foods.example", cookie: "jata_customer_session=opaque-token" },
    }));
    expect(response.status).toBe(503);
    expect(response.cookies.get("jata_customer_session")?.value).toBe("");
  });
});
