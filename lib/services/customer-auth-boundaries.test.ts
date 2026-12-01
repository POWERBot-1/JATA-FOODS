import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { requestCustomerEmailChallenge, verifyCustomerEmailChallenge } from "./customer-email-auth";
import { createCustomerWhatsAppLink, CustomerWhatsAppLinkError } from "./customer-whatsapp-linking";
import { customerCookieIsSecure, hasCustomerJsonContentType, hasTrustedCustomerOrigin, readCustomerJson } from "./customer-http-auth";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("default-off customer identity boundaries", () => {
  it("does not query a DB or contact a provider when email authentication is disabled", async () => {
    vi.stubEnv("CUSTOMER_EMAIL_AUTH_ENABLED", "false");
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const transaction = vi.fn(); const db = { $transaction: transaction } as unknown as PrismaClient;
    await expect(requestCustomerEmailChallenge(db, { email: "synthetic@example.invalid", clientIp: "192.0.2.1" })).rejects.toThrow();
    await expect(verifyCustomerEmailChallenge(db, { email: "synthetic@example.invalid", code: "123456", clientIp: "192.0.2.1" })).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed on weak or reused customer secrets before database or provider calls", async () => {
    vi.stubEnv("CUSTOMER_EMAIL_AUTH_ENABLED", "true");
    vi.stubEnv("EMAIL_CHALLENGE_HMAC_PEPPER", "synthetic-customer-challenge-secret-000000000000");
    vi.stubEnv("CUSTOMER_AUTH_IP_HMAC_PEPPER", "synthetic-customer-address-secret-11111111111111");
    vi.stubEnv("CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER", "synthetic-customer-rate-secret-2222222222222222");
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const transaction = vi.fn(); const db = { $transaction: transaction } as unknown as PrismaClient;
    const request = () => requestCustomerEmailChallenge(db, { email: "synthetic@example.invalid", clientIp: "192.0.2.1" });
    vi.stubEnv("AUTH_RATE_LIMIT_PEPPER", "synthetic-customer-challenge-secret-000000000000");
    await expect(request()).rejects.toThrow("not configured");
    vi.stubEnv("AUTH_RATE_LIMIT_PEPPER", "");
    vi.stubEnv("CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER", " synthetic-customer-address-secret-11111111111111 ");
    await expect(request()).rejects.toThrow("not configured");
    vi.stubEnv("CUSTOMER_AUTH_RATE_LIMIT_HMAC_PEPPER", " ".repeat(40));
    await expect(request()).rejects.toThrow("not configured");
    expect(transaction).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses link issuance before querying when the linking switch is disabled", async () => {
    vi.stubEnv("CUSTOMER_WHATSAPP_LINKING_ENABLED", "false");
    const transaction = vi.fn(); const db = { $transaction: transaction } as unknown as PrismaClient;
    await expect(createCustomerWhatsAppLink(db, "not-a-session", "+15551234567")).rejects.toBeInstanceOf(CustomerWhatsAppLinkError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("requires HTTPS for customer requests and secure cookies in production", () => {
    vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("PUBLIC_BASE_URL", "http://fixture.example.invalid");
    const http = new NextRequest("http://fixture.example.invalid/", { headers: { origin: "http://fixture.example.invalid" } });
    expect(hasTrustedCustomerOrigin(http)).toBe(false);
    expect(customerCookieIsSecure()).toBe(true);
    vi.stubEnv("PUBLIC_BASE_URL", "https://fixture.example.invalid");
    const good = new NextRequest("https://fixture.example.invalid/", { headers: { origin: "https://fixture.example.invalid" } });
    const foreign = new NextRequest("https://fixture.example.invalid/", { headers: { origin: "https://other.example.invalid" } });
    expect(hasTrustedCustomerOrigin(good)).toBe(true);
    expect(hasTrustedCustomerOrigin(foreign)).toBe(false);
    expect(customerCookieIsSecure()).toBe(true);
  });

  it("strictly recognizes JSON and bounds actual streamed bytes", async () => {
    const json = new NextRequest("https://fixture.example.invalid/", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: '{"ok":true}' });
    expect(hasCustomerJsonContentType(json)).toBe(true);
    expect(await readCustomerJson(json)).toEqual({ ok: true });
    const bogus = new NextRequest("https://fixture.example.invalid/", { method: "POST", headers: { "content-type": "application/json-evil" }, body: "{}" });
    expect(hasCustomerJsonContentType(bogus)).toBe(false);
    const oversized = new NextRequest("https://fixture.example.invalid/", { method: "POST", headers: { "content-length": "1" }, body: "x".repeat(8193) });
    expect(await readCustomerJson(oversized)).toBeNull();
    const invalidUtf8 = new NextRequest("https://fixture.example.invalid/", { method: "POST", body: new Uint8Array([0xff]) });
    await expect(readCustomerJson(invalidUtf8)).rejects.toThrow();
  });
});
