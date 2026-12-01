import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { revokeCommerceSession } from "@/lib/services/commerce-sessions";
import { CUSTOMER_SESSION_COOKIE, customerCookieIsSecure, hasTrustedCustomerOrigin } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ loggedOut: false }, 403);
  try { await revokeCommerceSession(db, request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value); }
  catch { return json({ loggedOut: false }, 503); }
  const response = json({ loggedOut: true }, 200);
  response.cookies.set({ name: CUSTOMER_SESSION_COOKIE, value: "", httpOnly: true, secure: customerCookieIsSecure(),
    sameSite: "lax", path: "/", expires: new Date(0) });
  return response;
}
