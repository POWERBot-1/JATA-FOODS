import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isRecentMfaVerification } from "@/lib/services/staff-sessions";
import { sendConsentedWhatsAppTemplate, type SendOutcome } from "@/lib/services/send-consented-whatsapp-template";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 16_384;

function json(body: unknown, status: number, retryAfterSeconds?: number | null) {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (retryAfterSeconds !== undefined && retryAfterSeconds !== null) headers["Retry-After"] = String(retryAfterSeconds);
  return NextResponse.json(body, { status, headers });
}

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
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(data);
}

function statusFor(outcome: SendOutcome): number {
  if (outcome.state === "SENT") return 200;
  if (outcome.state === "IN_PROGRESS_OR_UNKNOWN") return 202;
  if (outcome.state === "DISABLED") return 503;
  if (outcome.state === "FAILED") return outcome.kind === "RETRYABLE" ? 429 : outcome.kind === "UNKNOWN" ? 202 : 422;
  if (outcome.reason === "INVALID_REQUEST") return 400;
  return outcome.reason === "AUTHORIZATION_DENIED" ? 403 : 409;
}

/**
 * Explicit owner action only. No webhook or worker creates an outbound send.
 * The same intent must always reuse its Idempotency-Key; unknown outcomes need
 * reconciliation, not a new key or an automatic retry.
 */
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ error: "Not authorized" }, 403);
  let verified: Awaited<ReturnType<typeof getVerifiedStaffPrincipal>>;
  try { verified = await getVerifiedStaffPrincipal(request); }
  catch { return json({ error: "Send unavailable" }, 503); }
  if (!verified) return json({ error: "Not authorized" }, 401);
  if (verified.principal.role !== "OWNER" || !isRecentMfaVerification(verified.session.mfaVerifiedAt, new Date())) {
    return json({ error: "Not authorized" }, 403);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return json({ error: "Invalid request" }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ error: "Invalid request" }, 413);

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ error: "Invalid request" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid request" }, 400);
  const data = body as Record<string, unknown>;
  if (Object.keys(data).some((key) => !["buyerId", "to", "templateName", "languageCode", "components"].includes(key)) ||
      typeof data.buyerId !== "string" || typeof data.to !== "string" || typeof data.templateName !== "string" ||
      typeof data.languageCode !== "string" || (data.components !== undefined && !Array.isArray(data.components))) {
    return json({ error: "Invalid request" }, 400);
  }

  try {
    const outcome = await sendConsentedWhatsAppTemplate(db, {
      buyerId: data.buyerId,
      to: data.to,
      templateName: data.templateName,
      languageCode: data.languageCode,
      components: data.components as Array<Record<string, unknown>> | undefined,
      idempotencyKey: request.headers.get("idempotency-key") ?? "",
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
    });
    return json(outcome, statusFor(outcome), outcome.state === "FAILED" && outcome.kind === "RETRYABLE" ? outcome.retryAfterSeconds : undefined);
  } catch {
    // Never return exception text, provider bodies or credentials.
    return json({ error: "Send unavailable; do not retry with a new key without reconciliation" }, 503);
  }
}
