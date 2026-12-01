import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { revokeStaffSession } from "@/lib/services/staff-sessions";
import { hasTrustedRequestOrigin, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) {
    return NextResponse.json({ loggedOut: false }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const token = request.cookies.get(STAFF_SESSION_COOKIE)?.value;
  try {
    await revokeStaffSession(db, token);
  } catch {
    return NextResponse.json({ loggedOut: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const response = NextResponse.json({ loggedOut: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set({
    name: STAFF_SESSION_COOKIE,
    value: "",
    httpOnly: true,
    secure: new URL(process.env.PUBLIC_BASE_URL as string).protocol === "https:",
    sameSite: "lax",
    path: "/api/staff",
    expires: new Date(0),
  });
  return response;
}
