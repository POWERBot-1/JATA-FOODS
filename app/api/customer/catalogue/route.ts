import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { listBuyerMarketplaceProducts } from "@/lib/services/marketplace-catalogue";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
function positiveInteger(value: string | null, fallback: number): number | null {
  if (value === null) return fallback;
  if (!/^[0-9]{1,5}$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function GET(request: NextRequest) {
  const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
  if (!sessionToken) return json({ error: "Customer authentication required" }, 401);
  const tenantId = request.nextUrl.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 128) return json({ error: "A valid tenantId is required" }, 400);
  const page = positiveInteger(request.nextUrl.searchParams.get("page"), 1);
  const pageSize = positiveInteger(request.nextUrl.searchParams.get("pageSize"), 20);
  if (page === null || page > 10000 || pageSize === null || pageSize > 40) return json({ error: "Invalid pagination" }, 400);
  const search = request.nextUrl.searchParams.get("search") ?? "";
  const categorySlug = request.nextUrl.searchParams.get("category") ?? "";
  if (search.length > 100 || categorySlug.length > 80) return json({ error: "Catalogue filter is too long" }, 400);
  try {
    return json(await listBuyerMarketplaceProducts(db, {
      tenantId, sessionToken, search, categorySlug, page, pageSize,
    }));
  } catch (error) {
    if (error instanceof BuyerAuthorizationRejectedError) return json({ error: "Buyer catalogue access is not authorized" }, 403);
    return json({ error: "Buyer catalogue is temporarily unavailable" }, 503);
  }
}
