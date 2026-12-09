import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
import { resolveCommerceSession } from "@/lib/services/commerce-sessions";
import { isCustomerStepUpFresh } from "@/lib/services/customer-step-up";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

/**
 * Returns authentication state only. Buyer membership, capabilities and
 * purchasing authority are resolved by their own server-side workflows.
 */
export async function GET(request: NextRequest) {
  const token = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value;
  try {
    const session = await resolveCommerceSession(db, token);
    if (!session) return json({ authenticated: false }, 401);
    return json({
      authenticated: true,
      expiresAt: session.expiresAt.toISOString(),
      assurance: session.assurance,
      stepUpSatisfied: isCustomerStepUpFresh(session.authenticatedAt, new Date()),
    }, 200);
  } catch {
    return json({ authenticated: false }, 503);
  }
}
