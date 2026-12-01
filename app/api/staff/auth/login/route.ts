import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { authenticateStaffWithPasswordAndTotp } from "@/lib/services/staff-login";
import { hasTrustedRequestOrigin, resolveSignedClientIp, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 16 * 1024;

async function readBodyLimited(request: NextRequest, maximumBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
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

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ authenticated: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ authenticated: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ authenticated: false }, 413);
  }

  const clientIp = resolveSignedClientIp(request);
  if (!clientIp) return json({ authenticated: false }, 403);

  let body: unknown;
  try {
    const raw = await readBodyLimited(request, MAX_BODY_BYTES);
    if (raw === null) return json({ authenticated: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ authenticated: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ authenticated: false }, 400);
  }
  const input = body as Record<string, unknown>;
  if (typeof input.email !== "string" || typeof input.password !== "string" ||
      typeof input.totpCode !== "string" || !/^\\d{6}$/.test(input.totpCode) ||
      input.email.length > 254 || input.password.length > 1024) {
    return json({ authenticated: false }, 400);
  }

  const rateLimitPepper = process.env.AUTH_RATE_LIMIT_PEPPER ?? "";
  const mfaEncryptionKeyHex = process.env.MFA_ENCRYPTION_KEY_HEX ?? "";
  const mfaEncryptionKeyVersion = process.env.MFA_ENCRYPTION_KEY_VERSION ?? "";
  if (Buffer.byteLength(rateLimitPepper, "utf8") < 32 ||
      !/^[a-f0-9]{64}$/i.test(mfaEncryptionKeyHex) ||
      !mfaEncryptionKeyVersion) {
    return json({ authenticated: false }, 503);
  }

  try {
    const result = await authenticateStaffWithPasswordAndTotp(db, {
      email: input.email,
      password: input.password,
      totpCode: input.totpCode,
      clientIp,
      rateLimitPepper,
      mfaEncryptionKeyHex,
      mfaEncryptionKeyVersion,
    });
    if (!result.authenticated) return json({ authenticated: false }, 401);

    const response = json({ authenticated: true, expiresAt: result.session.expiresAt.toISOString() }, 200);
    response.cookies.set({
      name: STAFF_SESSION_COOKIE,
      value: result.session.token,
      httpOnly: true,
      secure: new URL(process.env.PUBLIC_BASE_URL as string).protocol === "https:",
      sameSite: "lax",
      path: "/api/staff",
      expires: result.session.expiresAt,
    });
    return response;
  } catch {
    return json({ authenticated: false }, 503);
  }
}
