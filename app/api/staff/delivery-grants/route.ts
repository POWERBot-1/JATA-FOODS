import { isIsolatedDeliveryTest } from "@/lib/services/delivery-test-containment";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isDeliveryTenantId } from "@/lib/services/delivery-tenant-scope";
import { DeliveryGrantRejectedError, provisionDeliveryGrant } from "@/lib/services/provision-delivery-grant";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (status: number, body: unknown) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  if (!isIsolatedDeliveryTest()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!hasTrustedRequestOrigin(request)) return reply(403, { changed: false });
  const principal = await getVerifiedStaffPrincipal(request);
  if (!principal) return reply(401, { changed: false });
  const tenantId = request.headers.get("x-jata-delivery-tenant");
  if (!isDeliveryTenantId(tenantId)) return reply(400, { changed: false });
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return reply(415, { changed: false });
  const reader = request.body?.getReader();
  if (!reader) return reply(400, { changed: false });
  let raw = "", size = 0;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2048) { await reader.cancel(); return reply(413, { changed: false }); }
      raw += decoder.decode(chunk.value, { stream: true });
    }
    raw += decoder.decode();
  } catch { return reply(400, { changed: false }); }
  finally { reader.releaseLock(); }
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return reply(400, { changed: false }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400, { changed: false });
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((key) => !["kind", "subjectId", "action", "expectedVersion", "expiresAt", "reasonCode"].includes(key)) ||
      typeof b.kind !== "string" || typeof b.subjectId !== "string" || typeof b.action !== "string" ||
      typeof b.reasonCode !== "string" || !(b.expectedVersion === null || typeof b.expectedVersion === "number") ||
      (b.expiresAt !== undefined && (typeof b.expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(b.expiresAt) ||
        !Number.isFinite(Date.parse(b.expiresAt)) || new Date(b.expiresAt).toISOString() !== b.expiresAt))) return reply(400, { changed: false });
  try {
    const result = await provisionDeliveryGrant(db, {
      tenantId, actorStaffUserId: principal.session.staffUserId, staffSessionId: principal.session.id, mfaVerifiedAt: principal.session.mfaVerifiedAt,
      kind: b.kind as "STAFF" | "DRIVER" | "PARTNER" | "EVIDENCE_SUBMIT" | "EVIDENCE_REVIEW", subjectId: b.subjectId, action: b.action as "SET" | "REVOKE",
      expectedVersion: b.expectedVersion as number | null, reasonCode: b.reasonCode as "ONBOARDING" | "RENEWAL" | "ACCESS_REMOVED" | "OTHER",
      ...(typeof b.expiresAt === "string" ? { expiresAt: new Date(b.expiresAt) } : {}),
    });
    return reply(200, { changed: true, ...result });
  } catch (error) {
    return reply(error instanceof DeliveryGrantRejectedError ? 409 : 503, { changed: false });
  }
}
