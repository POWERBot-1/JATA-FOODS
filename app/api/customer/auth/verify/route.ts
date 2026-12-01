import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
import { verifyCustomerEmailChallenge } from "@/lib/services/customer-email-auth";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
function secureCookie(): boolean { try { return new URL(process.env.PUBLIC_BASE_URL ?? "").protocol === "https:"; } catch { return process.env.NODE_ENV === "production"; } }

async function readJson(request: NextRequest): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > 8192) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 8192) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ authenticated: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ authenticated: false }, 415);
  try {
    const body = await readJson(request);
    if (!body) return json({ authenticated: false }, 400);
    if (typeof body.email !== "string" || typeof body.code !== "string" || body.email.length > 254 || !/^\d{6}$/.test(body.code)) return json({ authenticated: false }, 400);
    const session = await verifyCustomerEmailChallenge(db, { email: body.email, code: body.code });
    const response = json({ authenticated: true, accountStatus: session.principalStatus, expiresAt: session.expiresAt.toISOString() }, 200);
    response.cookies.set({ name: CUSTOMER_SESSION_COOKIE, value: session.token, httpOnly: true, secure: secureCookie(), sameSite: "lax", path: "/api/customer", expires: session.expiresAt });
    return response;
  } catch {
    return json({ authenticated: false, message: "Invalid or expired code." }, 401);
  }
}
