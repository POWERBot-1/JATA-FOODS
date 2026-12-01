import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSignedClientIp, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { requestCustomerEmailChallenge } from "@/lib/services/customer-email-auth";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ requested: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ requested: false }, 415);
  const ip = resolveSignedClientIp(request);
  if (!ip) return json({ requested: false }, 403);
  try {
    const body = await request.json() as Record<string, unknown>;
    if (typeof body.email !== "string" || body.email.length > 254) return json({ requested: false }, 400);
    await requestCustomerEmailChallenge(db, { email: body.email, clientIp: ip });
    return json({ requested: true, message: "If the address can receive mail, a verification code has been sent." }, 202);
  } catch {
    return json({ requested: false, message: "Unable to send a verification code right now." }, 503);
  }
}
