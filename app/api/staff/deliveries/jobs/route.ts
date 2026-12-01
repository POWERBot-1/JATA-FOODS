import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { createDeliveryJob, DeliveryJobRejectedError } from "@/lib/services/create-delivery-job";
import { isDeliveryTenantId } from "@/lib/services/delivery-tenant-scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 2048;

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readBodyLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export async function POST(request: NextRequest) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!hasTrustedRequestOrigin(request)) return json({ created: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ created: false }, 401);
  const tenantId = request.headers.get("x-jata-delivery-tenant");
  if (!isDeliveryTenantId(tenantId)) return json({ created: false }, 400);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ created: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ created: false }, 413);

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ created: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ created: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof (body as Record<string, unknown>).orderId !== "string") {
    return json({ created: false }, 400);
  }

  try {
    const result = await createDeliveryJob(db, {
      orderId: (body as Record<string, string>).orderId,
      tenantId,
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
    });
    return json({ created: true, ...result }, result.replayed ? 200 : 201);
  } catch (error) {
    if (error instanceof DeliveryJobRejectedError) return json({ created: false }, 409);
    return json({ created: false }, 503);
  }
}
