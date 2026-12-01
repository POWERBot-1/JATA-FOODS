import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isRecentMfaVerification } from "@/lib/services/staff-sessions";
import { getWhatsAppOutboundControl, setWhatsAppOutboundControl, type WhatsAppControlReason, type WhatsAppControlState } from "@/lib/services/whatsapp-outbound-control";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
async function owner(request: NextRequest) {
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified || verified.principal.role !== "OWNER" || !isRecentMfaVerification(verified.session.mfaVerifiedAt, new Date())) return null;
  return { actorStaffUserId: verified.session.staffUserId, staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt };
}
async function readBody(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const parts: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength;
      if (length > 2048) { await reader.cancel(); return null; }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(parts.map((part) => Buffer.from(part))).toString("utf8");
}

export async function GET(request: NextRequest) {
  try {
    const principal = await owner(request);
    if (!principal) return json({ error: "Not authorized" }, 403);
    return json(await getWhatsAppOutboundControl(db, principal), 200);
  } catch { return json({ error: "Control unavailable" }, 503); }
}

/** Pause/resume affects only owner-initiated outbound attempts, never STOP ingestion. */
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ error: "Not authorized" }, 403);
  try {
    const principal = await owner(request);
    if (!principal) return json({ error: "Not authorized" }, 403);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return json({ error: "Invalid request" }, 415);
    const raw = await readBody(request);
    if (raw === null) return json({ error: "Invalid request" }, 413);
    let data: unknown;
    try { data = JSON.parse(raw); } catch { return json({ error: "Invalid request" }, 400); }
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) => key !== "state" && key !== "reason") ||
        !("state" in data) || (data.state !== "PAUSED" && data.state !== "ACTIVE") ||
        !("reason" in data) || typeof data.reason !== "string" ||
        !["INCIDENT", "MAINTENANCE", "CONTROLLED_ACTIVATION", "OTHER"].includes(data.reason)) return json({ error: "Invalid request" }, 400);
    return json(await setWhatsAppOutboundControl(db, principal, { state: data.state as WhatsAppControlState, reason: data.reason as WhatsAppControlReason }), 200);
  } catch { return json({ error: "Control unavailable" }, 503); }
}
