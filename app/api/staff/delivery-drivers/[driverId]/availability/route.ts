import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { confirmDeliveryAvailability, DeliveryAvailabilityRejectedError } from "@/lib/services/confirm-delivery-availability";
import { isDeliveryTenantId } from "@/lib/services/delivery-tenant-scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BYTES = 2048;
function json(body: unknown, status: number) { return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }); }
async function readLimited(request: NextRequest) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}
export async function POST(request: NextRequest, context: { params: Promise<{ driverId: string }> }) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!hasTrustedRequestOrigin(request)) return json({ updated: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ updated: false }, 401);
  if (verified.principal.role !== "OWNER" && verified.principal.role !== "OPERATIONS") return json({ updated: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ updated: false }, 415);
  const length = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > MAX_BYTES) return json({ updated: false }, 413);
  const driverId = (await context.params).driverId;
  const tenantId = request.headers.get("x-jata-delivery-tenant");
  if (!driverId || driverId.length > 128 || !isDeliveryTenantId(tenantId)) return json({ updated: false }, 400);
  let data: unknown;
  try {
    const raw = await readLimited(request);
    if (raw === null) return json({ updated: false }, 413);
    data = JSON.parse(raw);
  } catch { return json({ updated: false }, 400); }
  if (!data || typeof data !== "object" || Array.isArray(data)) return json({ updated: false }, 400);
  const body = data as Record<string, unknown>;
  if (body.driverConfirmed !== true || typeof body.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(body.idempotencyKey)) return json({ updated: false }, 400);
  try {
    const result = await confirmDeliveryAvailability(db, { driverId, tenantId, actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt,
      driverConfirmed: true, idempotencyKey: body.idempotencyKey });
    return json({ updated: true, ...result }, 200);
  } catch (error) {
    if (error instanceof DeliveryAvailabilityRejectedError) return json({ updated: false }, 409);
    return json({ updated: false }, 503);
  }
}
