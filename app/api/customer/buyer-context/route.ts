import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
import { resolveCommerceSession } from "@/lib/services/commerce-sessions";
import { listCustomerBuyerContexts } from "@/lib/services/customer-buyer-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

/**
 * Lists only buyer organisations linked to the verified customer principal.
 * This is a read-only presentation endpoint, not an authorization decision.
 */
export async function GET(request: NextRequest) {
  const token = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value;
  try {
    const session = await resolveCommerceSession(db, token);
    if (!session) return json({ authenticated: false, buyers: [] }, 401);

    const buyers = await listCustomerBuyerContexts(db, session.principalId);
    return json({ authenticated: true, buyers }, 200);
  } catch {
    return json({ authenticated: false, buyers: [] }, 503);
  }
}
