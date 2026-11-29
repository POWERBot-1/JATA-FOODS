import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { reviewSupplierApplication, SupplierReviewRejectedError } from "@/lib/services/review-supplier-application";
import { upsertSupplierOffer, SupplierOfferRejectedError } from "@/lib/services/upsert-supplier-offer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 4096;

async function readLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  let total = 0;
  const chunks: Uint8Array[] = [];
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
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  return typeof data[key] === "string" ? data[key] as string : undefined;
}

async function parseBody(request: NextRequest): Promise<Record<string, unknown> | null> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  try {
    const raw = await readLimited(request);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ supplierId: string }> }) {
  if (!hasTrustedRequestOrigin(request)) return json({ updated: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ updated: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ updated: false }, 403);
  const body = await parseBody(request);
  if (!body) return json({ updated: false }, 400);
  const { supplierId } = await context.params;
  const action = stringField(body, "action");
  if (!action) return json({ updated: false }, 400);

  try {
    const result = await reviewSupplierApplication(db, {
      supplierId,
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
      action: action as "START_REVIEW" | "APPROVE" | "REJECT" | "SUSPEND" | "VERIFY_FOOD_SAFETY",
      ...(action === "VERIFY_FOOD_SAFETY" ? {
        evidenceRef: stringField(body, "evidenceRef") ?? "",
        validUntil: new Date(stringField(body, "validUntil") ?? ""),
      } : {}),
      ...(action === "REJECT" || action === "SUSPEND" ? {
        reasonCode: stringField(body, "reasonCode") ?? "",
      } : {}),
    } as Parameters<typeof reviewSupplierApplication>[1]);
    return json({ updated: true, ...result }, 200);
  } catch (error) {
    if (error instanceof SupplierReviewRejectedError) return json({ updated: false }, 403);
    return json({ updated: false }, 503);
  }
}

export async function PUT(request: NextRequest, context: { params: Promise<{ supplierId: string }> }) {
  if (!hasTrustedRequestOrigin(request)) return json({ saved: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ saved: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ saved: false }, 403);
  const body = await parseBody(request);
  if (!body) return json({ saved: false }, 400);
  const { supplierId } = await context.params;
  const productId = stringField(body, "productId");
  const priceValidUntil = new Date(stringField(body, "priceValidUntil") ?? "");
  if (!productId || !Number.isFinite(priceValidUntil.getTime()) ||
      typeof body.unitCostMinor !== "number" || typeof body.minimumOrderQtyMilli !== "number" ||
      typeof body.leadTimeHours !== "number" || typeof body.available !== "boolean" ||
      typeof body.availableQuantityMilli !== "number" || typeof body.coldChainCapable !== "boolean" ||
      (body.capacityQuantityMilli !== undefined && typeof body.capacityQuantityMilli !== "number")) {
    return json({ saved: false }, 400);
  }
  try {
    const result = await upsertSupplierOffer(db, {
      supplierId,
      productId,
      supplierSku: stringField(body, "supplierSku"),
      unitCostMinor: body.unitCostMinor,
      minimumOrderQtyMilli: body.minimumOrderQtyMilli,
      leadTimeHours: body.leadTimeHours,
      available: body.available,
      availableQuantityMilli: body.availableQuantityMilli,
      capacityQuantityMilli: body.capacityQuantityMilli as number | undefined,
      coldChainCapable: body.coldChainCapable,
      priceValidUntil,
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
    });
    return json({ saved: true, ...result }, result.created ? 201 : 200);
  } catch (error) {
    if (error instanceof SupplierOfferRejectedError) return json({ saved: false }, 403);
    return json({ saved: false }, 503);
  }
}
