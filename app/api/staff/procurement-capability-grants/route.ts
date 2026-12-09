import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";
import {
  changeProcurementReviewCapability,
  ProcurementCapabilityGrantRejectedError,
  type ProcurementCapabilityGrantAction,
  type ProcurementCapabilityGrantReason,
} from "@/lib/services/procurement-capability-grants";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 2048;
const REASONS: ProcurementCapabilityGrantReason[] = [
  "ROLE_ASSIGNMENT", "ACCESS_REVIEW", "ACCESS_REMOVAL", "OTHER",
];

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  } });
}

async function readBody(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  let raw = "";
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      raw += decoder.decode(value, { stream: true });
    }
    return raw + decoder.decode();
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** Only the initial bootstrap owner may grant/revoke this dedicated capability. */
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ changed: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ changed: false }, 401);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ changed: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ changed: false }, 413);

  let body: unknown;
  try {
    const raw = await readBody(request);
    if (raw === null) return json({ changed: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ changed: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ changed: false }, 400);
  const data = body as Record<string, unknown>;
  if (Object.keys(data).some((key) =>
    !["targetStaffUserId", "action", "expectedVersion", "reasonCode"].includes(key)) ||
    typeof data.targetStaffUserId !== "string" || !data.targetStaffUserId.trim() ||
    data.targetStaffUserId.length > 128 ||
    (data.action !== "GRANT" && data.action !== "REVOKE") ||
    !Number.isSafeInteger(data.expectedVersion) || (data.expectedVersion as number) < 0 ||
    typeof data.reasonCode !== "string" || !REASONS.includes(data.reasonCode as ProcurementCapabilityGrantReason)) {
    return json({ changed: false }, 400);
  }

  const sessionToken = request.cookies.get(STAFF_SESSION_COOKIE)?.value ?? "";
  try {
    const result = await changeProcurementReviewCapability(db, {
      sessionToken,
      sessionId: verified.session.id,
      actorStaffUserId: verified.session.staffUserId,
      actorCommerceVersion: verified.session.commerceVersion,
      targetStaffUserId: data.targetStaffUserId,
      action: data.action as ProcurementCapabilityGrantAction,
      expectedVersion: data.expectedVersion as number,
      reasonCode: data.reasonCode as ProcurementCapabilityGrantReason,
    });
    return json({ changed: result.changed, capability: result.capability,
      action: result.action, commerceVersion: result.commerceVersion }, 200);
  } catch (error) {
    if (error instanceof ProcurementCapabilityGrantRejectedError) return json({ changed: false }, 409);
    return json({ changed: false }, 503);
  }
}
