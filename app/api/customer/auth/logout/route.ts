import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { revokeCommerceSession } from "@/lib/services/commerce-sessions";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function secureCookie(): boolean { try { return new URL(process.env.PUBLIC_BASE_URL ?? "").protocol === "https:"; } catch { return process.env.NODE_ENV === "production"; } }
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return NextResponse.json({ loggedOut: false }, { status: 403, headers: { "Cache-Control": "no-store" } });
  try { await revokeCommerceSession(db, request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value); }
  catch { return NextResponse.json({ loggedOut: false }, { status: 503, headers: { "Cache-Control": "no-store" } }); }
  const response = NextResponse.json({ loggedOut: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set({ name: CUSTOMER_SESSION_COOKIE, value: "", httpOnly: true, secure: secureCookie(), sameSite: "lax", path: "/api/customer", expires: new Date(0) });
  return response;
}
