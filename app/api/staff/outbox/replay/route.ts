import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { replayDeadLetteredOutboxEvent } from "@/lib/services/replay-dead-lettered-outbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 4096;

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

/** Explicit staff-only recovery. It never runs as part of normal worker polling. */
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ replayed: false }, 403);

  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ replayed: false }, 401);

  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ replayed: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ replayed: false }, 413);
  }

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ replayed: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ replayed: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ replayed: false }, 400);
  }
  const eventId = (body as Record<string, unknown>).eventId;
  if (typeof eventId !== "string" || !eventId.trim() || eventId.length > 128) {
    return json({ replayed: false }, 400);
  }

  try {
    const result = await replayDeadLetteredOutboxEvent(db, {
      eventId,
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
    });
    return json({ replayed: true, eventId: result.eventId }, 200);
  } catch {
    return json({ replayed: false }, 409);
  }
}
