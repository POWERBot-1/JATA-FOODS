import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSupplierCommerceSession, SUPPLIER_SESSION_COOKIE } from "@/lib/services/supplier-commerce-sessions";
import { submitSupplierProductProposal, SupplierProductProposalRejectedError } from "@/lib/services/supplier-product-proposals";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isSupplierCommerceAuthenticationSupported, isSupplierProductProposalSchemaReady } from "@/lib/services/supplier-workspace-api-availability";

export async function GET(request: NextRequest) {
  if (!isSupplierProductProposalSchemaReady() || !isSupplierCommerceAuthenticationSupported()) {
    return json({ proposals: [] }, 404);
  }
  const session = await resolveSupplierCommerceSession(db, request.cookies.get(SUPPLIER_SESSION_COOKIE)?.value);
  if (!session) return json({ proposals: [] }, 401);
  if (!session.membership.capabilities.includes("OFFER_READ")) return json({ proposals: [] }, 403);
  try {
    const proposals = await db.supplierProductProposal.findMany({
      where: { supplierId: session.supplierId },
      orderBy: { createdAt: "desc" }, take: 100,
      select: {
        id: true, name: true, status: true, reviewNotes: true, reviewedAt: true,
        publishedProductId: true, createdAt: true,
        category: { select: { name: true, slug: true } },
      },
    });
    return json({ proposals: proposals.map(item => ({
      ...item, reviewedAt: item.reviewedAt?.toISOString() ?? null,
      createdAt: item.createdAt.toISOString(),
    })), limit: 100 });
  } catch { return json({ proposals: [] }, 503); }
}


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

export async function POST(request: NextRequest) {
  if (!isSupplierProductProposalSchemaReady() || !isSupplierCommerceAuthenticationSupported()) {
    return json({ submitted: false }, 404);
  }
  if (!hasTrustedRequestOrigin(request)) return json({ submitted: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ submitted: false }, 415);
  const session = await resolveSupplierCommerceSession(db, request.cookies.get(SUPPLIER_SESSION_COOKIE)?.value);
  if (!session) return json({ submitted: false }, 401);
  if (!session.membership.capabilities.includes("OFFER_WRITE")) return json({ submitted: false }, 403);
  const body = await readBody(request);
  if (!body || typeof body.categoryId !== "string" || typeof body.name !== "string" ||
      typeof body.baseUnit !== "string" || typeof body.storageType !== "string" ||
      typeof body.requiresColdChain !== "boolean" || typeof body.proposedUnitPriceMinor !== "number" ||
      typeof body.minimumOrderQtyMilli !== "number" ||
      (body.description !== undefined && typeof body.description !== "string") ||
      (body.unitWeightMilliKg !== undefined && typeof body.unitWeightMilliKg !== "number") ||
      (body.packDescription !== undefined && typeof body.packDescription !== "string")) {
    return json({ submitted: false }, 400);
  }
  try {
    const result = await submitSupplierProductProposal(db, {
      session, categoryId: body.categoryId, name: body.name,
      description: body.description as string | undefined, baseUnit: body.baseUnit,
      unitWeightMilliKg: body.unitWeightMilliKg as number | undefined,
      packDescription: body.packDescription as string | undefined, storageType: body.storageType,
      requiresColdChain: body.requiresColdChain, proposedUnitPriceMinor: body.proposedUnitPriceMinor,
      minimumOrderQtyMilli: body.minimumOrderQtyMilli,
    });
    return json({ submitted: true, proposalId: result.proposalId }, 201);
  } catch (error) {
    if (error instanceof SupplierProductProposalRejectedError) return json({ submitted: false }, 409);
    return json({ submitted: false }, 503);
  }
}
