import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isRecentMfaVerification } from "@/lib/services/staff-sessions";
import { acknowledgeUnhandledWhatsAppReceipt, getUnhandledWhatsAppReceipt, listUnhandledWhatsAppReceipts } from "@/lib/services/whatsapp-unhandled-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Review a durable unsupported-event receipt; payloads are never logged here. */
export async function GET(request: NextRequest) {
  try {
    const verified = await getVerifiedStaffPrincipal(request);
    if (!verified || verified.principal.role !== "OWNER" || !isRecentMfaVerification(verified.session.mfaVerifiedAt, new Date())) {
      return json({ error: "Not authorized" }, 403);
    }
    const principal = { actorStaffUserId: verified.session.staffUserId, staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt };
    const hash = request.nextUrl.searchParams.get("hash");
    const result = hash === null ? { receipts: await listUnhandledWhatsAppReceipts(db, principal) }
      : await getUnhandledWhatsAppReceipt(db, principal, hash);
    return json(result, 200);
  } catch {
    return json({ error: "Review unavailable" }, 404);
  }
}

async function readLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 4096) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(data);
}

/** Owner attestation only after identity and any possible opt-out were resolved. */
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ error: "Not authorized" }, 403);
  try {
    const verified = await getVerifiedStaffPrincipal(request);
    if (!verified || verified.principal.role !== "OWNER" || !isRecentMfaVerification(verified.session.mfaVerifiedAt, new Date())) {
      return json({ error: "Not authorized" }, 403);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return json({ error: "Invalid request" }, 415);
    const raw = await readLimited(request);
    if (raw === null) return json({ error: "Invalid request" }, 413);
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !["hash", "confirmedConsentAndIdentityReviewed", "revokeAddresses", "confirmedRedactedFragmentsReviewed"].includes(key)) ||
        !("hash" in body) || typeof body.hash !== "string" ||
        !("confirmedConsentAndIdentityReviewed" in body) || body.confirmedConsentAndIdentityReviewed !== true ||
        ("confirmedRedactedFragmentsReviewed" in body && typeof body.confirmedRedactedFragmentsReviewed !== "boolean") ||
        ("revokeAddresses" in body && (!Array.isArray(body.revokeAddresses) ||
          body.revokeAddresses.some((address: unknown) => typeof address !== "string")))) {
      return json({ error: "Invalid request" }, 400);
    }
    const principal = { actorStaffUserId: verified.session.staffUserId, staffSessionId: verified.session.id, mfaVerifiedAt: verified.session.mfaVerifiedAt };
    const addresses = "revokeAddresses" in body ? body.revokeAddresses as string[] : [];
    const redactedReviewed = "confirmedRedactedFragmentsReviewed" in body && body.confirmedRedactedFragmentsReviewed === true;
    return json(await acknowledgeUnhandledWhatsAppReceipt(db, principal, body.hash, true, addresses, redactedReviewed), 200);
  } catch {
    return json({ error: "Review unavailable" }, 409);
  }
}
