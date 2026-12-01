import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { hasStaffPermission } from "@/lib/domain/authorization";
import {
  createSupplierReferralLink,
  SupplierReferralLinkRejectedError,
} from "@/lib/services/create-supplier-referral-link";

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

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ created: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ created: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ created: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ created: false }, 415);
  }
  const baseUrl = process.env.PUBLIC_BASE_URL;
  if (!baseUrl) return json({ created: false }, 503);
  let applicationBase: URL;
  try {
    applicationBase = new URL(baseUrl);
    if (applicationBase.protocol !== "https:" && applicationBase.hostname !== "localhost") return json({ created: false }, 503);
  } catch {
    return json({ created: false }, 503);
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ created: false }, 413);
  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ created: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ created: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ created: false }, 400);
  const data = body as Record<string, unknown>;
  if (typeof data.label !== "string" ||
      (data.maxUses !== undefined && typeof data.maxUses !== "number") ||
      (data.expiresAt !== undefined && typeof data.expiresAt !== "string")) {
    return json({ created: false }, 400);
  }

  try {
    const result = await createSupplierReferralLink(db, {
      label: data.label,
      maxUses: data.maxUses as number | undefined,
      expiresAt: data.expiresAt ? new Date(data.expiresAt as string) : undefined,
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
    });
    const applicationUrl = new URL("/suppliers/apply", applicationBase);
    applicationUrl.searchParams.set("ref", result.token);
    return json({
      created: true,
      referralCodeId: result.referralCodeId,
      applicationUrl: applicationUrl.toString(),
      expiresAt: result.expiresAt.toISOString(),
      maxUses: result.maxUses,
    }, 201);
  } catch (error) {
    if (error instanceof SupplierReferralLinkRejectedError) return json({ created: false }, 409);
    return json({ created: false }, 503);
  }
}
