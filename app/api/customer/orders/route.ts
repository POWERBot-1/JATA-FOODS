import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { BuyerOrderAccessError, getBuyerOrders } from "@/lib/services/customer-buyer-orders";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

/** Returns only the verified buyer's orders and delivery status. */
export async function GET(request: NextRequest) {
  const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  const orderNumber = request.nextUrl.searchParams.get("orderNumber") ?? undefined;
  if (!tenantId?.trim() || tenantId.length > 128) return json({ error: "A valid buyer organization is required" }, 400);
  if (orderNumber !== undefined && orderNumber.length > 64) return json({ error: "Invalid order number" }, 400);

  try {
    return json({ orders: await getBuyerOrders(db, sessionToken, tenantId, orderNumber) });
  } catch (error) {
    if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer order access is not authorized" }, 403);
    if (error instanceof BuyerOrderAccessError && error.code === "NOT_FOUND") return json({ error: "Order not found" }, 404);
    if (error instanceof BuyerOrderAccessError) return json({ error: "A valid buyer organization is required" }, 400);
    return json({ error: "Buyer orders are temporarily unavailable" }, 503);
  }
}
