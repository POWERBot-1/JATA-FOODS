import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { offerDeliveryAssignment, DeliveryAssignmentRejectedError } from "@/lib/services/offer-delivery-assignment";
import { isDeliverySandboxApiEnabled } from "@/lib/services/delivery-sandbox-gate";
import { readDeliverySandboxBody } from "@/lib/services/delivery-sandbox-body";
import { isDeliveryTenantId } from "@/lib/services/delivery-tenant-scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(body: unknown, status: number) { return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }); }

export async function POST(request: NextRequest, context: { params: Promise<{ deliveryId: string }> }) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!isDeliverySandboxApiEnabled()) return json({ created: false }, 404);
  if (!hasTrustedRequestOrigin(request)) return json({ created: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ created: false }, 401);
  if (verified.principal.role !== "OWNER" && verified.principal.role !== "OPERATIONS") return json({ created: false }, 403);
  const deliveryId = (await context.params).deliveryId;
  const tenantId = request.headers.get("x-jata-delivery-tenant");
  const body = await readDeliverySandboxBody(request);
  if (!isDeliveryTenantId(tenantId) || !deliveryId || deliveryId.length > 128 || !body || typeof body.driverId !== "string" || !body.driverId || body.driverId.length > 128) return json({ created: false }, 400);
  try {
    const result = await offerDeliveryAssignment(db, { deliveryId, tenantId, driverId: body.driverId, actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt });
    // The token is returned once and never stored in plaintext. No transport is triggered.
    return json({ created: true, ...result }, 201);
  } catch (error) {
    if (error instanceof DeliveryAssignmentRejectedError) return json({ created: false }, 409);
    return json({ created: false }, 503);
  }
}
