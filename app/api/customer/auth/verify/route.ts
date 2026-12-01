import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSignedClientIp } from "@/lib/services/staff-http-auth";
import { CUSTOMER_SESSION_COOKIE, customerCookieIsSecure, hasCustomerJsonContentType,
  hasTrustedCustomerOrigin, readCustomerJson } from "@/lib/services/customer-http-auth";
import { verifyCustomerEmailChallenge } from "@/lib/services/customer-email-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ authenticated: false }, 403);
  if (!hasCustomerJsonContentType(request)) return json({ authenticated: false }, 415);
  const clientIp = resolveSignedClientIp(request);
  if (!clientIp) return json({ authenticated: false }, 403);
  try {
    const body = await readCustomerJson(request);
    if (!body || typeof body.email !== "string" || typeof body.code !== "string" || body.email.length > 254 || !/^\d{6}$/.test(body.code)) {
      return json({ authenticated: false }, 400);
    }
    const session = await verifyCustomerEmailChallenge(db, { email: body.email, code: body.code, clientIp });
    const response = json({ authenticated: true, accountStatus: session.principalStatus, expiresAt: session.expiresAt.toISOString() }, 200);
    response.cookies.set({ name: CUSTOMER_SESSION_COOKIE, value: session.token, httpOnly: true, secure: customerCookieIsSecure(),
      sameSite: "lax", path: "/", expires: session.expiresAt });
    return response;
  } catch {
    return json({ authenticated: false, message: "Invalid or expired code." }, 401);
  }
}
