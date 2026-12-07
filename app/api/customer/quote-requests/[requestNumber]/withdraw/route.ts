import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CustomerStepUpRequiredError } from "@/lib/services/customer-step-up";
import {
  BuyerQuoteWithdrawalInputError,
  BuyerQuoteWithdrawalUnavailableError,
  withdrawBuyerQuoteRequest,
} from "@/lib/services/customer-buyer-quote-withdrawal";
import { CUSTOMER_SESSION_COOKIE, hasTrustedCustomerOrigin } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ requestNumber: string }> },
) {
  if (!hasTrustedCustomerOrigin(request)) return json({ error: "Untrusted request origin" }, 403);
  const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 128) return json({ error: "A valid tenantId is required" }, 400);
  const { requestNumber } = await context.params;
  try {
    return json(await withdrawBuyerQuoteRequest(db, sessionToken, tenantId, requestNumber));
  } catch (error) {
    if (error instanceof CustomerStepUpRequiredError) return json({ error: error.message, code: "STEP_UP_REQUIRED" }, 428);
    if (error instanceof BuyerQuoteWithdrawalInputError) return json({ error: error.message }, 400);
    if (error instanceof BuyerQuoteWithdrawalUnavailableError) return json({ error: error.message, code: "QUOTE_REQUEST_NOT_WITHDRAWABLE" }, 409);
    if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer quote request access is not authorized" }, 403);
    return json({ error: "Quote request withdrawal is temporarily unavailable" }, 503);
  }
}
