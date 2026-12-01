import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSignedClientIp } from "@/lib/services/staff-http-auth";
import { hasCustomerJsonContentType, hasTrustedCustomerOrigin, readCustomerJson } from "@/lib/services/customer-http-auth";
import { requestCustomerEmailChallenge } from "@/lib/services/customer-email-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ requested: false }, 403);
  if (!hasCustomerJsonContentType(request)) return json({ requested: false }, 415);
  const clientIp = resolveSignedClientIp(request);
  if (!clientIp) return json({ requested: false }, 403);
  try {
    const body = await readCustomerJson(request);
    if (!body || typeof body.email !== "string" || body.email.length > 254) return json({ requested: false }, 400);
    await requestCustomerEmailChallenge(db, { email: body.email, clientIp });
    return json({ requested: true, message: "If the address can receive mail, a verification code has been sent." }, 202);
  } catch {
    return json({ requested: false, message: "Unable to send a verification code right now." }, 503);
  }
}
