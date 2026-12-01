import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSupplierCommerceSession, SUPPLIER_SESSION_COOKIE } from "@/lib/services/supplier-commerce-sessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await resolveSupplierCommerceSession(
    db,
    request.cookies.get(SUPPLIER_SESSION_COOKIE)?.value,
  );
  if (!session) {
    return NextResponse.json({ error: "unauthenticated_or_ineligible" }, {
      status: 401, headers: { "Cache-Control": "no-store" },
    });
  }
  if (!session.membership.capabilities.includes("OFFER_READ")) {
    return NextResponse.json({ error: "forbidden" }, {
      status: 403, headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    const offers = await db.supplierProduct.findMany({
      where: { supplierId: session.supplierId },
      orderBy: { updatedAt: "desc" },
      take: 100,
      select: {
        id: true, supplierSku: true, unitCost: true, currency: true,
        minimumOrderQty: true, leadTimeHours: true, available: true,
        availableQuantity: true, capacityQuantity: true, coldChainCapable: true,
        lastAvailabilityConfirmedAt: true, priceValidUntil: true, updatedAt: true,
        product: { select: { id: true, sku: true, name: true, description: true,
          baseUnit: true, packDescription: true, status: true,
          category: { select: { name: true, slug: true } } } },
      },
    });
    return NextResponse.json({
      supplierId: session.supplierId,
      membershipRole: session.membership.role,
      offers: offers.map(offer => ({
        ...offer,
        unitCost: offer.unitCost.toString(),
        minimumOrderQty: offer.minimumOrderQty.toString(),
        availableQuantity: offer.availableQuantity.toString(),
        capacityQuantity: offer.capacityQuantity?.toString() ?? null,
        lastAvailabilityConfirmedAt: offer.lastAvailabilityConfirmedAt?.toISOString() ?? null,
        priceValidUntil: offer.priceValidUntil?.toISOString() ?? null,
        updatedAt: offer.updatedAt.toISOString(),
      })),
      limit: 100,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "unavailable" }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
