import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal } from "@/lib/services/staff-http-auth";
import { hasStaffPermission } from "@/lib/domain/authorization";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const verified = await getVerifiedStaffPrincipal(request);
  if (!verified) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!hasStaffPermission(verified.principal, "supplier:read")) {
    return NextResponse.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  const requestedStatus = request.nextUrl.searchParams.get("status");
  const allowedStatuses = ["APPLIED", "UNDER_REVIEW", "APPROVED", "REJECTED", "SUSPENDED"] as const;
  if (requestedStatus && !allowedStatuses.includes(requestedStatus as typeof allowedStatuses[number])) {
    return NextResponse.json({ error: "invalid_status" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const suppliers = await db.supplier.findMany({
      where: requestedStatus
        ? { status: requestedStatus as typeof allowedStatuses[number] }
        : { status: { in: ["APPLIED", "UNDER_REVIEW"] } },
      orderBy: [{ appliedAt: "asc" }, { createdAt: "asc" }],
      take: 100,
      select: {
        id: true,
        legalName: true,
        applicantContactName: true,
        tradingName: true,
        businessDescription: true,
        supplierType: true,
        productCategories: true,
        phoneE164: true,
        email: true,
        county: true,
        locality: true,
        status: true,
        appliedAt: true,
        reviewedAt: true,
        foodSafetyVerified: true,
        foodSafetyValidUntil: true,
      },
    });
    return NextResponse.json({
      suppliers: suppliers.map((supplier) => ({
        ...supplier,
        appliedAt: supplier.appliedAt?.toISOString() ?? null,
        reviewedAt: supplier.reviewedAt?.toISOString() ?? null,
        foodSafetyValidUntil: supplier.foodSafetyValidUntil?.toISOString() ?? null,
      })),
      limit: 100,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
