import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasStaffPermission } from "@/lib/domain/authorization";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";
import { readCustomerJson } from "@/lib/services/customer-http-auth";
import {
  approvePendingBuyerOrganization, BuyerOrganizationRejectedError,
  createPendingBuyerOrganization, type BuyerOrgCapability,
} from "@/lib/services/buyer-organization-onboarding";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function authorization(request: NextRequest, verified: NonNullable<Awaited<ReturnType<typeof getVerifiedStaffPrincipal>>>) {
  return {
    sessionToken: request.cookies.get(STAFF_SESSION_COOKIE)?.value ?? "",
    staffUserId: verified.session.staffUserId,
    sessionId: verified.session.id,
    staffVersion: verified.session.commerceVersion,
  };
}

async function staff(request: NextRequest, permission: "buyer:read" | "buyer:write") {
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) return { response: json({ error: "unauthenticated" }, 401) } as const;
  if (!hasStaffPermission(verified.principal, permission)) return { response: json({ error: "forbidden" }, 403) } as const;
  return { verified } as const;
}

export async function GET(request: NextRequest) {
  const auth = await staff(request, "buyer:write");
  if ("response" in auth) return auth.response;
  try {
    const applications = await db.buyerMembership.findMany({
      where: { status: "PENDING", tenant: { status: "PENDING", buyer: { status: "PENDING" } } },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: {
        id: true, principalId: true, role: true, capabilities: true, createdAt: true,
        tenant: { select: { id: true, status: true, buyer: { select: { id: true, legalName: true, tradingName: true, businessType: true, taxId: true, status: true } } } },
      },
    });
    return json({ applications: applications.map(item => ({
      membershipId: item.id, principalId: item.principalId, role: item.role,
      capabilities: item.capabilities, createdAt: item.createdAt.toISOString(),
      buyer: item.tenant.buyer, tenant: { id: item.tenant.id, status: item.tenant.status },
    })), limit: 100 });
  } catch { return json({ error: "unavailable" }, 503); }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ created: false }, 403);
  const auth = await staff(request, "buyer:write");
  if ("response" in auth) return auth.response;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ created: false }, 415);
  let body: Record<string, unknown> | null;
  try { body = await readCustomerJson(request); } catch { return json({ created: false }, 400); }
  if (!body || typeof body.principalId !== "string" || typeof body.legalName !== "string" ||
      typeof body.businessType !== "string" || typeof body.idempotencyKey !== "string" ||
      (body.tradingName !== undefined && typeof body.tradingName !== "string") ||
      (body.taxId !== undefined && typeof body.taxId !== "string")) return json({ created: false }, 400);
  try {
    const result = await createPendingBuyerOrganization(db, {
      principalId: body.principalId, legalName: body.legalName, businessType: body.businessType,
      tradingName: body.tradingName as string | undefined, taxId: body.taxId as string | undefined,
      idempotencyKey: body.idempotencyKey, authorization: authorization(request, auth.verified),
    });
    return json({ created: true, ...result }, 201);
  } catch (error) {
    if (error instanceof BuyerOrganizationRejectedError) return json({ created: false }, 409);
    return json({ created: false }, 503);
  }
}

export async function PATCH(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ approved: false }, 403);
  const auth = await staff(request, "buyer:write");
  if ("response" in auth) return auth.response;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json({ approved: false }, 415);
  let body: Record<string, unknown> | null;
  try { body = await readCustomerJson(request); } catch { return json({ approved: false }, 400); }
  const capabilities = body?.capabilities;
  if (!body || typeof body.buyerId !== "string" || typeof body.tenantId !== "string" ||
      typeof body.membershipId !== "string" || typeof body.approvalRef !== "string" ||
      !Array.isArray(capabilities) || capabilities.some(value => typeof value !== "string")) {
    return json({ approved: false }, 400);
  }
  try {
    await approvePendingBuyerOrganization(db, {
      buyerId: body.buyerId, tenantId: body.tenantId, membershipId: body.membershipId,
      approvalRef: body.approvalRef, capabilities: capabilities as BuyerOrgCapability[],
      authorization: authorization(request, auth.verified),
    });
    return json({ approved: true });
  } catch (error) {
    if (error instanceof BuyerOrganizationRejectedError) return json({ approved: false }, 409);
    return json({ approved: false }, 503);
  }
}
