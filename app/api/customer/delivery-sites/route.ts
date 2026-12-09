import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CustomerStepUpRequiredError } from "@/lib/services/customer-step-up";
import {
  BuyerDeliverySiteInputError,
  createBuyerDeliverySite,
  listBuyerDeliverySites,
} from "@/lib/services/customer-buyer-delivery-sites";
import { CUSTOMER_SESSION_COOKIE, hasCustomerJsonContentType, hasTrustedCustomerOrigin, readCustomerJson } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
function token(request: NextRequest) {
  return request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
}
function errorResponse(error: unknown) {
  if (error instanceof CustomerStepUpRequiredError) return json({ error: error.message, code: "STEP_UP_REQUIRED" }, 428);
  if (error instanceof BuyerDeliverySiteInputError) return json({ error: error.message }, 400);
  if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer delivery-site access is not authorized" }, 403);
  return json({ error: "Buyer delivery sites are temporarily unavailable" }, 503);
}

export async function GET(request: NextRequest) {
  const sessionToken = token(request);
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 128) return json({ error: "A valid tenantId is required" }, 400);
  try {
    return json({ sites: await listBuyerDeliverySites(db, sessionToken, tenantId) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ error: "Untrusted request origin" }, 403);
  const sessionToken = token(request);
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  if (!hasCustomerJsonContentType(request)) return json({ error: "Content-Type must be application/json" }, 415);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 128) return json({ error: "A valid tenantId is required" }, 400);
  let body: Record<string, unknown> | null;
  try { body = await readCustomerJson(request); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!body) return json({ error: "Invalid or oversized JSON body" }, 400);
  try {
    const site = await createBuyerDeliverySite(db, sessionToken, tenantId, body);
    return json({ site }, 201);
  } catch (error) {
    return errorResponse(error);
  }
}
