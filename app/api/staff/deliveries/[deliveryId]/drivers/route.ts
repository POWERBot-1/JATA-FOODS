import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal } from "@/lib/services/staff-http-auth";
import { isDeliveryTenantId } from "@/lib/services/delivery-tenant-scope";
import {
  DeliveryMatchingRequestError,
  rankEligibleDeliveryDrivers,
} from "@/lib/services/rank-eligible-delivery-drivers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ deliveryId: string }> },
) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ drivers: [] }, 401);
  if (verified.principal.role !== "OWNER" && verified.principal.role !== "OPERATIONS") {
    return json({ drivers: [] }, 403);
  }
  const deliveryId = (await context.params).deliveryId;
  const tenantId = request.headers.get("x-jata-delivery-tenant");
  if (!deliveryId || deliveryId.length > 128 || !isDeliveryTenantId(tenantId)) return json({ drivers: [] }, 400);

  try {
    const drivers = await rankEligibleDeliveryDrivers(db, { deliveryId, tenantId, actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt });
    return json({ drivers }, 200);
  } catch (error) {
    if (error instanceof DeliveryMatchingRequestError) return json({ drivers: [] }, 409);
    return json({ drivers: [] }, 503);
  }
}
