import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { hasStaffPermission } from "@/lib/domain/authorization";
import {
  reviewSupplierApplication,
  SupplierReviewRejectedError,
  type SupplierReviewReasonCode,
} from "@/lib/services/review-supplier-application";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 8192;
const REASON_CODES: SupplierReviewReasonCode[] = [
  "DOCUMENTS_INCOMPLETE",
  "FOOD_SAFETY_NON_COMPLIANT",
  "DUPLICATE_APPLICATION",
  "FRAUD_RISK",
  "OTHER",
];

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
  if (!hasTrustedRequestOrigin(request)) return json({ updated: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ updated: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ updated: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ updated: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ updated: false }, 413);
  }

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ updated: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ updated: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ updated: false }, 400);

  const supplierId = (await context.params).supplierId;
  if (!supplierId || supplierId.length > 128) return json({ updated: false }, 400);
  const data = body as Record<string, unknown>;
  const common = {
    supplierId,
    actorStaffUserId: verified.session.staffUserId,
    staffSessionId: verified.session.id,
    mfaVerifiedAt: verified.session.mfaVerifiedAt,
  };

  try {
    let result: Awaited<ReturnType<typeof reviewSupplierApplication>>;
    switch (data.action) {
      case "START_REVIEW":
        result = await reviewSupplierApplication(db, { ...common, action: "START_REVIEW" });
        break;
      case "VERIFY_FOOD_SAFETY": {
        if (typeof data.evidenceRef !== "string" || typeof data.validUntil !== "string") {
          return json({ updated: false }, 400);
        }
        const validUntil = new Date(data.validUntil);
        if (!Number.isFinite(validUntil.getTime())) return json({ updated: false }, 400);
        result = await reviewSupplierApplication(db, {
          ...common,
          action: "VERIFY_FOOD_SAFETY",
          evidenceRef: data.evidenceRef,
          validUntil,
        });
        break;
      }
      case "APPROVE":
        result = await reviewSupplierApplication(db, { ...common, action: "APPROVE" });
        break;
      case "REJECT":
      case "SUSPEND": {
        if (typeof data.reasonCode !== "string" || !REASON_CODES.includes(data.reasonCode as SupplierReviewReasonCode)) {
          return json({ updated: false }, 400);
        }
        result = await reviewSupplierApplication(db, {
          ...common,
          action: data.action,
          reasonCode: data.reasonCode as SupplierReviewReasonCode,
        });
        break;
      }
      default:
        return json({ updated: false }, 400);
    }
    return json({ updated: true, supplierId: result.supplierId, status: result.status }, 200);
  } catch (error) {
    if (error instanceof SupplierReviewRejectedError) return json({ updated: false }, 409);
    return json({ updated: false }, 503);
  }
}
