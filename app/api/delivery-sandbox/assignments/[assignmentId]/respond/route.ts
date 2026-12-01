import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { createHmac } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasTrustedRequestOrigin, resolveSignedClientIp } from "@/lib/services/staff-http-auth";
import { isDeliverySandboxApiEnabled } from "@/lib/services/delivery-sandbox-gate";
import { readDeliverySandboxBody } from "@/lib/services/delivery-sandbox-body";
import { consumeSupplierIntakeRateLimit } from "@/lib/services/supplier-intake-rate-limit";
import { respondToDeliveryAssignment, DeliveryAssignmentResponseRejectedError } from "@/lib/services/respond-to-delivery-assignment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(body: unknown, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function POST(request: NextRequest, context: { params: Promise<{ assignmentId: string }> }) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!isDeliverySandboxApiEnabled()) return json({ accepted: false }, 404);
  if (!hasTrustedRequestOrigin(request)) return json({ accepted: false }, 403);
  const ip = resolveSignedClientIp(request);
  const pepper = process.env.AUTH_RATE_LIMIT_PEPPER ?? "";
  if (!ip || Buffer.byteLength(pepper, "utf8") < 32 || pepper.startsWith("REPLACE_")) return json({ accepted: false }, 503);
  try {
    const keyHash = createHmac("sha256", pepper).update(`delivery-sandbox-response:${ip}`).digest("hex");
    const rate = await consumeSupplierIntakeRateLimit(db, { keyHash });
    if (!rate.allowed) return json({ accepted: false }, 429, { "Retry-After": String(rate.retryAfterSeconds) });
  } catch { return json({ accepted: false }, 503); }
  const assignmentId = (await context.params).assignmentId;
  const body = await readDeliverySandboxBody(request);
  if (!assignmentId || assignmentId.length > 128 || !body || typeof body.responseToken !== "string" ||
      !/^[A-Za-z0-9_-]{32,64}$/.test(body.responseToken) || (body.decision !== "ACCEPT" && body.decision !== "DECLINE")) {
    return json({ accepted: false }, 400);
  }
  try {
    const result = await respondToDeliveryAssignment(db, { assignmentId, responseToken: body.responseToken, decision: body.decision });
    return json({ accepted: true, ...result }, 200);
  } catch (error) {
    if (error instanceof DeliveryAssignmentResponseRejectedError) return json({ accepted: false }, 409);
    return json({ accepted: false }, 503);
  }
}
