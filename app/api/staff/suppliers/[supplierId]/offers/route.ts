import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { SupplierOfferRejectedError, upsertSupplierOffer } from "@/lib/services/upsert-supplier-offer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 8192;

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

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ supplierId: string }> },
) {
  if (!hasTrustedRequestOrigin(request)) return json({ saved: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ saved: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ saved: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ saved: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ saved: false }, 413);

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ saved: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ saved: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ saved: false }, 400);
  const data = body as Record<string, unknown>;
  const supplierId = (await context.params).supplierId;
  const productId = data.productId;
  const priceValidUntil = typeof data.priceValidUntil === "string" ? new Date(data.priceValidUntil) : null;
  if (!supplierId || supplierId.length > 128 || typeof productId !== "string" ||
      !(priceValidUntil instanceof Date) || !Number.isFinite(priceValidUntil.getTime()) ||
      typeof data.unitCostMinor !== "number" || typeof data.minimumOrderQtyMilli !== "number" ||
      typeof data.leadTimeHours !== "number" || typeof data.available !== "boolean" ||
      typeof data.availableQuantityMilli !== "number" || typeof data.coldChainCapable !== "boolean" ||
      (data.capacityQuantityMilli !== undefined && typeof data.capacityQuantityMilli !== "number") ||
      (data.supplierSku !== undefined && typeof data.supplierSku !== "string")) {
    return json({ saved: false }, 400);
  }

  try {
    const result = await upsertSupplierOffer(db, {
      supplierId,
      productId,
      supplierSku: data.supplierSku as string | undefined,
      unitCostMinor: data.unitCostMinor,
      minimumOrderQtyMilli: data.minimumOrderQtyMilli,
      leadTimeHours: data.leadTimeHours,
      available: data.available,
      availableQuantityMilli: data.availableQuantityMilli,
      capacityQuantityMilli: data.capacityQuantityMilli as number | undefined,
      coldChainCapable: data.coldChainCapable,
      priceValidUntil,
      authorization: { sessionToken: request.cookies.get(STAFF_SESSION_COOKIE)?.value ?? "",
        staffUserId: verified.session.staffUserId, sessionId: verified.session.id, staffVersion: verified.session.commerceVersion },
    });
    return json({ saved: true, offerId: result.offerId, created: result.created }, 200);
  } catch (error) {
    if (error instanceof SupplierOfferRejectedError) return json({ saved: false }, 409);
    return json({ saved: false }, 503);
  }
}
