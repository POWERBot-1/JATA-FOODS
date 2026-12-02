import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import {
  BuyerQuoteRequestInputError,
  BuyerQuoteRequestNotFoundError,
} from "@/lib/services/customer-buyer-quote-requests";
import { listBuyerQuoteOffers } from "@/lib/services/customer-buyer-quote-offers";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  } });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ requestNumber: string }> },
) {
  const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 128) return json({ error: "A valid tenantId is required" }, 400);
  const { requestNumber } = await context.params;
  try {
    return json(await listBuyerQuoteOffers(db, sessionToken, tenantId, requestNumber));
  } catch (error) {
    if (error instanceof BuyerQuoteRequestInputError) return json({ error: error.message }, 400);
    if (error instanceof BuyerQuoteRequestNotFoundError) return json({ error: "Quote request not found" }, 404);
    if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer quote access is not authorized" }, 403);
    return json({ error: "Buyer quote offers are temporarily unavailable" }, 503);
  }
}
