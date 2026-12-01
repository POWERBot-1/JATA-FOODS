import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveCommerceSession } from "@/lib/services/commerce-sessions";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return NextResponse.json({ revoked: false }, { status: 403 });
  const session = await resolveCommerceSession(db, request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ revoked: false }, { status: 401 });
  try {
    const result = await db.commerceWhatsAppIdentity.updateMany({
      where: { principalId: session.principalId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return NextResponse.json({ revoked: true, count: result.count }, { headers: { "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ revoked: false }, { status: 503 }); }
}
