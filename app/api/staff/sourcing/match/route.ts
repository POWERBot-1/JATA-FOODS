import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { rankCurrentSupplierOffers, SupplierMatchingRequestError } from "@/lib/services/rank-current-supplier-offers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ offers: [] }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ offers: [] }, 401);
  if (verified.principal.role !== "OWNER" && verified.principal.role !== "PROCUREMENT") {
    return json({ offers: [] }, 403);
  }

  const params = request.nextUrl.searchParams;
  const productId = params.get("productId") ?? "";
  const requestedCounty = params.get("county") ?? "";
  const requestedLocality = params.get("locality") ?? "";
  const requestedQuantityMilli = Number(params.get("quantityMilli"));
  const maximumLeadTimeHours = Number(params.get("maximumLeadTimeHours"));
  if (!productId || productId.length > 128 || !requestedCounty || requestedCounty.length > 100 ||
      !requestedLocality || requestedLocality.length > 100 ||
      !Number.isSafeInteger(requestedQuantityMilli) || requestedQuantityMilli <= 0 ||
      !Number.isFinite(maximumLeadTimeHours) || maximumLeadTimeHours <= 0 || maximumLeadTimeHours > 720) {
    return json({ offers: [] }, 400);
  }

  try {
    const offers = await rankCurrentSupplierOffers(db, {
      productId,
      requestedQuantityMilli,
      requestedCounty,
      requestedLocality,
      maximumLeadTimeHours,
    });
    return json({ offers }, 200);
  } catch (error) {
    if (error instanceof SupplierMatchingRequestError) return json({ offers: [] }, 400);
    return json({ offers: [] }, 503);
  }
}
