import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { STAFF_SESSION_COOKIE, getVerifiedStaffPrincipal, hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { reviewSupplierProductProposal, SupplierProductProposalRejectedError } from "@/lib/services/supplier-product-proposals";
import { StaffAuthorizationRejectedError } from "@/lib/services/staff-authorization-transaction";
import { isSupplierProductProposalSchemaReady } from "@/lib/services/supplier-workspace-api-availability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 8192;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readBody(request: NextRequest): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

export async function GET(request: NextRequest) {
  if (!isSupplierProductProposalSchemaReady()) return json({ error: "not_found" }, 404);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ error: "unauthenticated" }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:read") ||
      !hasStaffPermission(verified.principal, "catalogue:read")) return json({ error: "forbidden" }, 403);
  const status = request.nextUrl.searchParams.get("status") ?? "PENDING_REVIEW";
  if (!["PENDING_REVIEW", "APPROVED", "REJECTED", "WITHDRAWN"].includes(status)) return json({ error: "invalid_status" }, 400);
  try {
    const proposals = await db.supplierProductProposal.findMany({
      where: { status: status as "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "WITHDRAWN" },
      orderBy: { createdAt: "asc" }, take: 100,
      select: {
        id: true, name: true, description: true, baseUnit: true, unitWeightKg: true,
        packDescription: true, storageType: true, requiresColdChain: true,
        proposedUnitPrice: true, currency: true, minimumOrderQty: true, status: true,
        reviewNotes: true, reviewedAt: true, publishedProductId: true, createdAt: true,
        supplier: { select: { id: true, legalName: true, tradingName: true, county: true, locality: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } },
        category: { select: { id: true, name: true, slug: true } },
      },
    });
    return json({ proposals: proposals.map(p => ({
      ...p, proposedUnitPrice: p.proposedUnitPrice.toString(),
      unitWeightKg: p.unitWeightKg?.toString() ?? null, minimumOrderQty: p.minimumOrderQty.toString(),
      reviewedAt: p.reviewedAt?.toISOString() ?? null, createdAt: p.createdAt.toISOString(),
      supplier: { ...p.supplier, foodSafetyValidUntil: p.supplier.foodSafetyValidUntil?.toISOString() ?? null },
    })), limit: 100 });
  } catch { return json({ error: "unavailable" }, 503); }
}

export async function POST(request: NextRequest) {
  if (!isSupplierProductProposalSchemaReady()) return json({ reviewed: false }, 404);
  if (!hasTrustedRequestOrigin(request)) return json({ reviewed: false }, 403);
  const staffToken = request.cookies.get(STAFF_SESSION_COOKIE)?.value;
  if (!staffToken) return json({ reviewed: false }, 401);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ reviewed: false }, 401);
  if (!hasStaffPermission(verified.principal, "catalogue:write")) return json({ reviewed: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ reviewed: false }, 415);
  const body = await readBody(request);
  if (!body || typeof body.proposalId !== "string" ||
      (body.decision !== "APPROVE" && body.decision !== "REJECT") ||
      (body.reviewNotes !== undefined && typeof body.reviewNotes !== "string") ||
      (body.sku !== undefined && typeof body.sku !== "string")) return json({ reviewed: false }, 400);
  try {
    const result = await reviewSupplierProductProposal(db, {
      proposalId: body.proposalId,
      authorization: { sessionToken: staffToken, sessionId: verified.session.id,
        staffUserId: verified.session.staffUserId, staffVersion: verified.session.commerceVersion },
      decision: body.decision, reviewNotes: body.reviewNotes as string | undefined,
      sku: body.sku as string | undefined,
    });
    return json({ reviewed: true, ...result });
  } catch (error) {
    if (error instanceof StaffAuthorizationRejectedError) return json({ reviewed: false }, 403);
    if (error instanceof SupplierProductProposalRejectedError) return json({ reviewed: false }, 409);
    return json({ reviewed: false }, 503);
  }
}
