import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CustomerStepUpRequiredError } from "@/lib/services/customer-step-up";
import {
  BuyerQuoteRequestInputError,
  BuyerQuoteRequestNotFoundError,
} from "@/lib/services/customer-buyer-quote-requests";
import {
  BuyerQuoteOfferSelectionConflictError,
  BuyerQuoteOfferSelectionRejectedError,
  selectBuyerQuoteOffer,
} from "@/lib/services/customer-buyer-quote-offer-selection";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  } });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ requestNumber: string; offerNumber: string }> },
) {
  if (!hasTrustedRequestOrigin(request)) return json({ selected: false }, 403);
  const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
  if (!sessionToken) return json({ selected: false }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 128) return json({ selected: false, error: "invalid_tenant" }, 400);
  const { requestNumber, offerNumber } = await context.params;
  try {
    const result = await selectBuyerQuoteOffer(db, sessionToken, { tenantId, requestNumber, offerNumber });
    return json({ selected: true, ...result }, result.replayed ? 200 : 202);
  } catch (error) {
    if (error instanceof CustomerStepUpRequiredError) return json({ selected: false, error: "step_up_required", code: "STEP_UP_REQUIRED" }, 428);
    if (error instanceof BuyerQuoteRequestInputError) return json({ selected: false, error: "invalid_request" }, 400);
    if (error instanceof BuyerQuoteRequestNotFoundError) return json({ selected: false, error: "quote_request_not_found" }, 404);
    if (error instanceof BuyerAuthorizationRejectedError) return json({ selected: false, error: "not_authorized" }, 403);
    if (error instanceof BuyerQuoteOfferSelectionConflictError) return json({ selected: false, error: "selection_conflict" }, 409);
    if (error instanceof BuyerQuoteOfferSelectionRejectedError) return json({ selected: false, error: "offer_not_eligible" }, 409);
    return json({ selected: false, error: "unavailable" }, 503);
  }
}
