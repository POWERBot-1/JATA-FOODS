import { NextRequest, NextResponse } from "next/server";
import { getVerifiedStaffPrincipal } from "@/lib/services/staff-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) {
    return NextResponse.json({ authenticated: false }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json({
    authenticated: true,
    staff: {
      id: verified.session.staffUserId,
      email: verified.session.email,
      displayName: verified.session.displayName,
      role: verified.session.role,
      expiresAt: verified.session.expiresAt.toISOString(),
    },
  }, { headers: { "Cache-Control": "no-store" } });
}
