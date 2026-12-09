import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSupplierCommerceSession, SUPPLIER_SESSION_COOKIE } from "@/lib/services/supplier-commerce-sessions";
import {
  listSupplierQuoteRequests,
  SupplierQuoteRequestDiscoveryRejectedError,
} from "@/lib/services/supplier-quote-request-discovery";
import { isSupplierCommerceAuthenticationSupported } from "@/lib/services/supplier-workspace-api-availability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  } });
}

export async function GET(request: NextRequest) {
  if (!isSupplierCommerceAuthenticationSupported()) return json({ error: "not_found" }, 404);
  const session = await resolveSupplierCommerceSession(
    db,
    request.cookies.get(SUPPLIER_SESSION_COOKIE)?.value,
  );
  if (!session) return json({ error: "unauthenticated_or_ineligible" }, 401);
  if (!session.membership.capabilities.includes("OFFER_READ")) return json({ error: "forbidden" }, 403);

  try {
    const result = await listSupplierQuoteRequests(db, session);
    return json(result);
  } catch (error) {
    if (error instanceof SupplierQuoteRequestDiscoveryRejectedError) return json({ error: "forbidden" }, 403);
    return json({ error: "unavailable" }, 503);
  }
}
