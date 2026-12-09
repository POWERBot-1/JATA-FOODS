import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CustomerStepUpRequiredError } from "@/lib/services/customer-step-up";
import {
  BuyerQuoteRequestCartUnavailableError,
  BuyerQuoteRequestIdempotencyConflictError,
  BuyerQuoteRequestInputError,
  BuyerQuoteRequestPriceUnavailableError,
  BuyerQuoteRequestVersionConflictError,
  createBuyerQuoteRequest,
  listBuyerQuoteRequests,
} from "@/lib/services/customer-buyer-quote-requests";
import { CUSTOMER_SESSION_COOKIE, hasCustomerJsonContentType, hasTrustedCustomerOrigin, readCustomerJson } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
function errorResponse(error: unknown) {
  if (error instanceof CustomerStepUpRequiredError) return json({ error: error.message, code: "STEP_UP_REQUIRED" }, 428);
  if (error instanceof BuyerQuoteRequestInputError) return json({ error: error.message }, 400);
  if (error instanceof BuyerQuoteRequestVersionConflictError) return json({ error: error.message, code: "CART_VERSION_CONFLICT" }, 409);
  if (error instanceof BuyerQuoteRequestIdempotencyConflictError) return json({ error: error.message, code: "IDEMPOTENCY_CONFLICT" }, 409);
  if (error instanceof BuyerQuoteRequestCartUnavailableError) return json({ error: error.message, code: "CART_UNAVAILABLE" }, 422);
  if (error instanceof BuyerQuoteRequestPriceUnavailableError) return json({ error: error.message, code: "PRICE_UNAVAILABLE" }, 422);
  if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer quote request access is not authorized" }, 403);
  return json({ error: "Buyer quote requests are temporarily unavailable" }, 503);
}
function token(request: NextRequest) {
  return request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
}

export async function GET(request: NextRequest) {
  const sessionToken = token(request);
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId) return json({ error: "A valid tenantId is required" }, 400);
  try {
    return json({ requests: await listBuyerQuoteRequests(db, sessionToken, tenantId) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ error: "Untrusted request origin" }, 403);
  const sessionToken = token(request);
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  if (!hasCustomerJsonContentType(request)) return json({ error: "Content-Type must be application/json" }, 415);
  let body: Record<string, unknown> | null;
  try { body = await readCustomerJson(request); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!body) return json({ error: "Invalid or oversized JSON body" }, 400);
  if (typeof body.tenantId !== "string") return json({ error: "tenantId is required" }, 400);
  try {
    const result = await createBuyerQuoteRequest(db, sessionToken, {
      tenantId: body.tenantId,
      expectedVersion: body.expectedVersion,
      idempotencyKey: request.headers.get("idempotency-key"),
    });
    return json(result, result.replayed ? 200 : 201);
  } catch (error) {
    return errorResponse(error);
  }
}
