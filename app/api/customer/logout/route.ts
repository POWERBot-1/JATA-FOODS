import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  CUSTOMER_SESSION_COOKIE,
  customerCookieIsSecure,
  hasTrustedCustomerOrigin,
} from "@/lib/services/customer-http-auth";
import { revokeCommerceSession } from "@/lib/services/commerce-sessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function response(status: number) {
  const result = NextResponse.json({ authenticated: false }, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  result.cookies.set({
    name: CUSTOMER_SESSION_COOKIE,
    value: "",
    httpOnly: true,
    secure: customerCookieIsSecure(),
    sameSite: "lax",
    path: "/",
    expires: new Date(0),
  });
  return result;
}

/** Revokes only the presented customer session; it never changes account state. */
export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) {
    return NextResponse.json({ authenticated: false }, {
      status: 403,
      headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
  }

  const token = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value;
  try {
    await revokeCommerceSession(db, token);
    return response(200);
  } catch {
    // Do not claim server-side logout succeeded if revocation could not be
    // persisted. The browser cookie is still cleared to reduce local exposure.
    return response(503);
  }
}
