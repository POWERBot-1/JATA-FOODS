import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isRecentMfaVerification } from "@/lib/services/staff-sessions";
import { closeWhatsAppHandoff, getWhatsAppHandoff, listWhatsAppHandoffs } from "@/lib/services/whatsapp-handoff-owner";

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

async function bodyLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

/** The authenticated owner can review the handoff inbox and bounded message detail. */
export async function GET(request: NextRequest) {
  try {
    const principal = await owner(request);
    if (!principal) return json({ error: "Not authorized" }, 403);
    const id = request.nextUrl.searchParams.get("conversationId");
    const result = id === null ? { handoffs: await listWhatsAppHandoffs(db, principal) }
      : await getWhatsAppHandoff(db, principal, id);
    return json(result, 200);
  } catch {
    return json({ error: "Handoff unavailable" }, 404);
  }
}

/** Close a handoff after review; this does not resume automation or send. */
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ error: "Not authorized" }, 403);
  try {
    const principal = await owner(request);
    if (!principal) return json({ error: "Not authorized" }, 403);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return json({ error: "Invalid request" }, 415);
    const raw = await bodyLimited(request);
    if (raw === null) return json({ error: "Invalid request" }, 413);
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "conversationId") ||
        !("conversationId" in body) || typeof body.conversationId !== "string") return json({ error: "Invalid request" }, 400);
    return json(await closeWhatsAppHandoff(db, principal, body.conversationId), 200);
  } catch {
    return json({ error: "Handoff unavailable" }, 409);
  }
}
