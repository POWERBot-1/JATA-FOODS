import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_SESSION_COOKIE, hasCustomerJsonContentType, hasTrustedCustomerOrigin, readCustomerJson } from "@/lib/services/customer-http-auth";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CustomerStepUpRequiredError } from "@/lib/services/customer-step-up";
import {
  BuyerCartInputError,
  BuyerCartProductUnavailableError,
  BuyerCartVersionConflictError,
  getBuyerCart,
  removeBuyerCartLine,
  setBuyerCartLine,
} from "@/lib/services/customer-buyer-cart";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}
function errorResponse(error: unknown) {
  if (error instanceof CustomerStepUpRequiredError) return json({ error: error.message, code: "STEP_UP_REQUIRED" }, 428);
  if (error instanceof BuyerCartInputError) return json({ error: error.message }, 400);
  if (error instanceof BuyerCartVersionConflictError) return json({ error: error.message, code: "CART_VERSION_CONFLICT" }, 409);
  if (error instanceof BuyerCartProductUnavailableError) return json({ error: error.message, code: "PRODUCT_UNAVAILABLE" }, 422);
  if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer access is not authorized" }, 403);
  return json({ error: "Buyer cart is temporarily unavailable" }, 503);
}
function sessionToken(request: NextRequest) {
  return request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
}
function validTenantId(value: string | null): value is string {
  return Boolean(value && value.trim() && value.length <= 128);
}

export async function GET(request: NextRequest) {
  const token = sessionToken(request);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!token) return json({ error: "Customer authentication required" }, 401);
  if (!validTenantId(tenantId)) return json({ error: "A valid tenantId is required" }, 400);
  try {
    return json(await getBuyerCart(db, token, tenantId));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ error: "Untrusted request origin" }, 403);
  const token = sessionToken(request);
  if (!token) return json({ error: "Customer authentication required" }, 401);
  if (!hasCustomerJsonContentType(request)) return json({ error: "Content-Type must be application/json" }, 415);
  let input: Record<string, unknown> | null;
  try { input = await readCustomerJson(request); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!input) return json({ error: "Invalid or oversized cart input" }, 400);
  if (typeof input.tenantId !== "string" || typeof input.productId !== "string") return json({ error: "tenantId and productId are required" }, 400);
  if (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 0) return json({ error: "A non-negative expectedVersion is required" }, 400);
  try {
    return json(await setBuyerCartLine(db, token, {
      tenantId: input.tenantId,
      productId: input.productId,
      quantity: input.quantity,
      expectedVersion: input.expectedVersion,
    }), 200);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ error: "Untrusted request origin" }, 403);
  const token = sessionToken(request);
  if (!token) return json({ error: "Customer authentication required" }, 401);
  if (!hasCustomerJsonContentType(request)) return json({ error: "Content-Type must be application/json" }, 415);
  let input: Record<string, unknown> | null;
  try { input = await readCustomerJson(request); } catch { return json({ error: "Invalid JSON body" }, 400); }
  if (!input) return json({ error: "Invalid or oversized cart input" }, 400);
  if (typeof input.tenantId !== "string" || typeof input.lineId !== "string") return json({ error: "tenantId and lineId are required" }, 400);
  if (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 0) return json({ error: "A non-negative expectedVersion is required" }, 400);
  try {
    return json(await removeBuyerCartLine(db, token, {
      tenantId: input.tenantId,
      lineId: input.lineId,
      expectedVersion: input.expectedVersion,
    }));
  } catch (error) {
    return errorResponse(error);
  }
}
