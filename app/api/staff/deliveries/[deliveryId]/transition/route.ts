import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { DeliveryTransitionRejectedError, transitionDelivery } from "@/lib/services/transition-delivery";
import { isDeliveryTenantId } from "@/lib/services/delivery-tenant-scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BYTES = 2048;
function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}

export async function POST(request: NextRequest, context: { params: Promise<{ deliveryId: string }> }) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!hasTrustedRequestOrigin(request)) return json({ updated: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ updated: false }, 401);
  if (verified.principal.role !== "OWNER" && verified.principal.role !== "OPERATIONS") return json({ updated: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ updated: false }, 415);
  const length = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > MAX_BYTES) return json({ updated: false }, 413);
  const deliveryId = (await context.params).deliveryId;
  const tenantId = request.headers.get("x-jata-delivery-tenant");
  if (!deliveryId || deliveryId.length > 128 || !isDeliveryTenantId(tenantId)) return json({ updated: false }, 400);
  let data: Record<string, unknown>;
  try {
    const raw = await readLimited(request);
    if (raw === null) return json({ updated: false }, 413);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ updated: false }, 400);
    data = parsed as Record<string, unknown>;
  } catch { return json({ updated: false }, 400); }
  if (typeof data.assignmentId !== "string" || !data.assignmentId || data.assignmentId.length > 128) return json({ updated: false }, 400);
  const common = { deliveryId, tenantId, assignmentId: data.assignmentId, actorStaffUserId: verified.session.staffUserId,
    staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt };
  try {
    let result: Awaited<ReturnType<typeof transitionDelivery>>;
    if (data.action === "PICK_UP" || data.action === "IN_TRANSIT") {
      result = await transitionDelivery(db, { ...common, action: data.action });
    } else if (data.action === "COMPLETE" && typeof data.proofOfDeliveryRef === "string" && data.recipientAcknowledged === true) {
      result = await transitionDelivery(db, { ...common, action: "COMPLETE", proofOfDeliveryRef: data.proofOfDeliveryRef, recipientAcknowledged: true });
    } else if (data.action === "CANCEL" && (data.reasonCode === "DRIVER_UNAVAILABLE" || data.reasonCode === "DISPATCH_ERROR" || data.reasonCode === "OTHER")) {
      result = await transitionDelivery(db, { ...common, action: "CANCEL", reasonCode: data.reasonCode });
    } else if (data.action === "FAIL" && (data.reasonCode === "CUSTOMER_UNAVAILABLE" || data.reasonCode === "DAMAGED" || data.reasonCode === "OTHER")) {
      result = await transitionDelivery(db, { ...common, action: "FAIL", reasonCode: data.reasonCode });
    } else if (data.action === "RETURN" && typeof data.returnEvidenceRef === "string" && data.goodsReturnedConfirmed === true) {
      result = await transitionDelivery(db, { ...common, action: "RETURN", returnEvidenceRef: data.returnEvidenceRef, goodsReturnedConfirmed: true });
    } else return json({ updated: false }, 400);
    return json({ updated: true, ...result }, 200);
  } catch (error) {
    if (error instanceof DeliveryTransitionRejectedError) return json({ updated: false }, 409);
    return json({ updated: false }, 503);
  }
}
