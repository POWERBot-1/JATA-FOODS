import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal } from "@/lib/services/staff-http-auth";
import { isRecentMfaVerification } from "@/lib/services/staff-sessions";
import { getWhatsAppOperationsSample } from "@/lib/services/whatsapp-operations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Redacted bounded records; caller cannot choose another tenant or phone. */
export async function GET(request: NextRequest) {
  try {
    const verified = await getVerifiedStaffPrincipal(request);
    if (!verified || verified.principal.role !== "OWNER" || !isRecentMfaVerification(verified.session.mfaVerifiedAt, new Date())) {
      return json({ error: "Not authorized" }, 403);
    }
    const principal = { actorStaffUserId: verified.session.staffUserId, staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt };
    return json(await getWhatsAppOperationsSample(db, principal), 200);
  } catch { return json({ error: "Operations unavailable" }, 503); }
}
