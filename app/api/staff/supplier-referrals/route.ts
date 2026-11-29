import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { createSupplierReferralLink, SupplierReferralLinkRejectedError } from "@/lib/services/create-supplier-referral-link";


export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 4096;

async function readLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  let total = 0;
  const chunks: Uint8Array[] = [];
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
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(all);
}

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return NextResponse.json({ created: false }, { status: 403 });
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ created: false }, { status: 415 });
  }
  const size = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(size) && size > MAX_BODY_BYTES) return NextResponse.json({ created: false }, { status: 413 });

  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return NextResponse.json({ created: false }, { status: 401 });
  if (!hasStaffPermission(verified.principal, "supplier:review")) return NextResponse.json({ created: false }, { status: 403 });
  if (!hasStaffPermission(verified.principal, "supplier:review")) return NextResponse.json({ created: false }, { status: 403 });
  let body: unknown;
  try {
    const raw = await readLimited(request);
    if (raw === null) return NextResponse.json({ created: false }, { status: 413 });
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ created: false }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ created: false }, { status: 400 });
  const data = body as Record<string, unknown>;
  if (typeof data.label !== "string" || typeof data.expiresAt !== "string" ||
      (data.maxUses !== undefined && typeof data.maxUses !== "number")) {
    return NextResponse.json({ created: false }, { status: 400 });
  }
  const expiresAt = new Date(data.expiresAt);
  if (!Number.isFinite(expiresAt.getTime())) return NextResponse.json({ created: false }, { status: 400 });

  try {
    const created = await createSupplierReferralLink(db, {
      label: data.label,
      expiresAt,
      maxUses: data.maxUses as number | undefined,
      actorStaffUserId: verified.session.staffUserId,
      staffSessionId: verified.session.id,
      mfaVerifiedAt: verified.session.mfaVerifiedAt,
    });
    const base = process.env.PUBLIC_BASE_URL;
    if (!base) return NextResponse.json({ created: false }, { status: 503 });
    return NextResponse.json({
      created: true,
      label: created.label,
      expiresAt: created.expiresAt.toISOString(),
      maxUses: created.maxUses,
      referralUrl: new URL(`/suppliers/apply?ref=${created.token}`, base).toString(),
    }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof SupplierReferralLinkRejectedError) return NextResponse.json({ created: false }, { status: 403 });
    return NextResponse.json({ created: false }, { status: 503 });
  }
}
