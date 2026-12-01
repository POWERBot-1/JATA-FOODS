import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";
import { approveSupplierMembership, revokeSupplierMembership, type SupplierMembershipCapability, type SupplierMembershipRole } from "@/lib/services/supplier-memberships";
import { SupplierAuthorizationRejectedError } from "@/lib/services/supplier-memberships";
import { SupplierMembershipRejectedError } from "@/lib/services/supplier-memberships";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 8192;
const ROLES: SupplierMembershipRole[] = ["SUPPLIER_ADMIN", "CATALOGUE_MANAGER", "INVENTORY_MANAGER", "ORDER_MANAGER"];
const CAPABILITIES: SupplierMembershipCapability[] = [
  "OFFER_READ", "OFFER_WRITE", "INVENTORY_READ", "INVENTORY_WRITE",
  "ORDER_READ", "ORDER_ACKNOWLEDGE", "BUSINESS_PROFILE_READ", "BUSINESS_PROFILE_WRITE",
];

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readBody(request: NextRequest): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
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
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function staffAuthorization(request: NextRequest, verified: NonNullable<Awaited<ReturnType<typeof getVerifiedStaffPrincipal>>>) {
  return {
    sessionToken: request.cookies.get(STAFF_SESSION_COOKIE)?.value ?? "",
    staffUserId: verified.session.staffUserId,
    sessionId: verified.session.id,
    staffVersion: verified.session.commerceVersion,
  };
}

export async function GET(request: NextRequest) {
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ error: "unauthenticated" }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:read")) return json({ error: "forbidden" }, 403);
  try {
    const memberships = await db.supplierMembership.findMany({
      where: { supplier: { status: "APPROVED" } },
      orderBy: [{ supplierId: "asc" }, { createdAt: "desc" }],
      take: 200,
      select: {
        id: true, supplierId: true, principalId: true, status: true, role: true,
        capabilities: true, approvedAt: true, approvalRef: true, expiresAt: true,
        revokedAt: true, createdAt: true,
        supplier: { select: { legalName: true, tradingName: true, status: true } },
        principal: { select: { kind: true, status: true, revokedAt: true, suspendedAt: true } },
      },
    });
    return json({ memberships: memberships.map(item => ({
      ...item, approvedAt: item.approvedAt?.toISOString() ?? null,
      expiresAt: item.expiresAt?.toISOString() ?? null, revokedAt: item.revokedAt?.toISOString() ?? null,
      createdAt: item.createdAt.toISOString(),
    })), limit: 200 });
  } catch { return json({ error: "unavailable" }, 503); }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ granted: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ granted: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ granted: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ granted: false }, 415);
  const body = await readBody(request);
  if (!body || typeof body.supplierId !== "string" || typeof body.principalId !== "string" ||
      typeof body.role !== "string" || !ROLES.includes(body.role as SupplierMembershipRole) ||
      !Array.isArray(body.capabilities) || body.capabilities.some(value => typeof value !== "string" || !CAPABILITIES.includes(value as SupplierMembershipCapability)) ||
      typeof body.approvalRef !== "string") return json({ granted: false }, 400);
  try {
    const result = await approveSupplierMembership(db, {
      supplierId: body.supplierId, principalId: body.principalId,
      role: body.role as SupplierMembershipRole,
      capabilities: body.capabilities as SupplierMembershipCapability[],
      approvalRef: body.approvalRef,
      authorization: staffAuthorization(request, verified),
    });
    return json({ granted: true, membershipId: result.membershipId }, 201);
  } catch (error) {
    if (error instanceof SupplierMembershipRejectedError) return json({ granted: false }, 409);
    return json({ granted: false }, 503);
  }
}

export async function DELETE(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ revoked: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return json({ revoked: false }, 401);
  if (!hasStaffPermission(verified.principal, "supplier:review")) return json({ revoked: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ revoked: false }, 415);
  const body = await readBody(request);
  if (!body || typeof body.membershipId !== "string" || !body.membershipId.trim() || body.membershipId.length > 128) {
    return json({ revoked: false }, 400);
  }
  try {
    await revokeSupplierMembership(db, {
      membershipId: body.membershipId,
      authorization: staffAuthorization(request, verified),
    });
    return json({ revoked: true });
  } catch (error) {
    if (error instanceof SupplierMembershipRejectedError) return json({ revoked: false }, 409);
    return json({ revoked: false }, 503);
  }
}
