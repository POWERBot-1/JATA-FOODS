import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CUSTOMER_SESSION_COOKIE, hasTrustedCustomerOrigin } from "@/lib/services/customer-http-auth";
import { unlinkCustomerWhatsApp } from "@/lib/services/customer-whatsapp-linking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ revoked: false }, 403);
  try {
    const count = await unlinkCustomerWhatsApp(db, request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "");
    return json({ revoked: true, count }, 200);
  } catch (error) {
    return json({ revoked: false }, error instanceof BuyerAuthorizationRejectedError ? 401 : 503);
  }
}
