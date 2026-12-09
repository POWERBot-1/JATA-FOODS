import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSupplierCommerceSession, SUPPLIER_SESSION_COOKIE } from "@/lib/services/supplier-commerce-sessions";
import {
  submitSupplierQuoteOffer,
  SupplierQuoteOfferConflictError,
  SupplierQuoteOfferRejectedError,
} from "@/lib/services/supplier-quote-offers";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isSupplierCommerceAuthenticationSupported } from "@/lib/services/supplier-workspace-api-availability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 2048;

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
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ requestNumber: string }> },
) {
  if (!isSupplierCommerceAuthenticationSupported()) return json({ submitted: false }, 404);
  if (!hasTrustedRequestOrigin(request)) return json({ submitted: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ submitted: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ submitted: false }, 413);

  const session = await resolveSupplierCommerceSession(db, request.cookies.get(SUPPLIER_SESSION_COOKIE)?.value);
  if (!session) return json({ submitted: false }, 401);
  if (!session.membership.capabilities.includes("OFFER_WRITE")) return json({ submitted: false }, 403);

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ submitted: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ submitted: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof (body as Record<string, unknown>).validUntil !== "string") {
    return json({ submitted: false }, 400);
  }

  const { requestNumber } = await context.params;
  try {
    const result = await submitSupplierQuoteOffer(db, {
      session, requestNumber, validUntil: (body as Record<string, unknown>).validUntil,
    });
    return json({ submitted: true, ...result }, 201);
  } catch (error) {
    if (error instanceof SupplierQuoteOfferConflictError) return json({ submitted: false, error: "offer_already_exists" }, 409);
    if (error instanceof SupplierQuoteOfferRejectedError) return json({ submitted: false, error: "offer_not_eligible" }, 409);
    return json({ submitted: false, error: "unavailable" }, 503);
  }
}
