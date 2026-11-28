import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { resolveStaffSession, type ResolvedStaffSession } from "@/lib/services/staff-sessions";
import type { VerifiedStaffPrincipal } from "@/lib/domain/authorization";

export const STAFF_SESSION_COOKIE = "jata_staff_session";
const MAX_PROXY_ASSERTION_AGE_SECONDS = 30;

export function hasTrustedRequestOrigin(request: NextRequest): boolean {
  const configured = process.env.PUBLIC_BASE_URL;
  const origin = request.headers.get("origin");
  if (!configured || !origin) return false;
  try {
    return new URL(origin).origin === new URL(configured).origin;
  } catch {
    return false;
  }
}

/**
 * Trust only an IP assertion signed by the controlled reverse proxy.
 * Expected headers: x-jata-client-ip, x-jata-client-ip-timestamp (Unix seconds),
 * x-jata-client-ip-signature = hex HMAC-SHA256(secret, "${timestamp}.${ip}").
 * Never fall back to X-Forwarded-For or X-Real-IP.
 */
export function resolveSignedClientIp(request: NextRequest, now = Date.now()): string | null {
  const ip = request.headers.get("x-jata-client-ip") ?? "";
  const timestamp = request.headers.get("x-jata-client-ip-timestamp") ?? "";
  const signature = request.headers.get("x-jata-client-ip-signature") ?? "";
  const secret = process.env.TRUSTED_PROXY_IP_HMAC_SECRET ?? "";
  if (!isIP(ip) || !/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature) ||
      Buffer.byteLength(secret, "utf8") < 32) return null;

  const issuedAt = Number(timestamp);
  if (!Number.isSafeInteger(issuedAt) ||
      Math.abs(Math.floor(now / 1000) - issuedAt) > MAX_PROXY_ASSERTION_AGE_SECONDS) return null;

  const expected = createHmac("sha256", secret).update(`${timestamp}.${ip}`, "utf8").digest();
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  return ip;
}

export async function getVerifiedStaffPrincipal(
  request: NextRequest,
): Promise<{ session: ResolvedStaffSession; principal: VerifiedStaffPrincipal } | null> {
  const token = request.cookies.get(STAFF_SESSION_COOKIE)?.value;
  const session = await resolveStaffSession(db, token);
  if (!session) return null;
  return {
    session,
    principal: {
      subject: session.staffUserId,
      role: session.role,
      status: "ACTIVE",
      authenticated: true,
      mfaVerified: true,
    },
  };
}
