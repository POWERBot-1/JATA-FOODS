import { createHmac } from "node:crypto";
import { describe, expect, it, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { hasTrustedRequestOrigin, resolveSignedClientIp } from "./staff-http-auth";

const secret = "test-proxy-signing-secret-at-least-32-bytes";

function request(headers: Record<string, string>) {
  return new NextRequest("https://jata.example/api/staff/auth/login", { headers });
}

describe("staff HTTP auth request boundary", () => {
  afterEach(() => {
    delete process.env.PUBLIC_BASE_URL;
    delete process.env.TRUSTED_PROXY_IP_HMAC_SECRET;
  });

  it("requires an exact configured origin", () => {
    process.env.PUBLIC_BASE_URL = "https://jata.example";
    expect(hasTrustedRequestOrigin(request({ origin: "https://jata.example" }))).toBe(true);
    expect(hasTrustedRequestOrigin(request({ origin: "https://evil.example" }))).toBe(false);
    expect(hasTrustedRequestOrigin(request({}))).toBe(false);
  });

  it("accepts only a fresh proxy-signed client IP assertion", () => {
    process.env.TRUSTED_PROXY_IP_HMAC_SECRET = secret;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const ip = "203.0.113.8";
    const signature = createHmac("sha256", secret).update(`${timestamp}.${ip}`).digest("hex");
    expect(resolveSignedClientIp(request({
      "x-jata-client-ip": ip,
      "x-jata-client-ip-timestamp": timestamp,
      "x-jata-client-ip-signature": signature,
      "x-forwarded-for": "198.51.100.99",
    }))).toBe(ip);
  });

  it("rejects forged, stale and missing signed IP assertions", () => {
    process.env.TRUSTED_PROXY_IP_HMAC_SECRET = secret;
    const timestamp = String(Math.floor(Date.now() / 1000) - 300);
    const ip = "203.0.113.8";
    const signature = createHmac("sha256", secret).update(`${timestamp}.${ip}`).digest("hex");
    expect(resolveSignedClientIp(request({
      "x-jata-client-ip": ip,
      "x-jata-client-ip-timestamp": timestamp,
      "x-jata-client-ip-signature": signature,
    }))).toBeNull();
    expect(resolveSignedClientIp(request({ "x-forwarded-for": ip }))).toBeNull();
  });
});
