import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveSupplierCommerceSession, SUPPLIER_SESSION_COOKIE } from "@/lib/services/supplier-commerce-sessions";
import { upsertSupplierOwnedOffer, SupplierOwnedOfferRejectedError } from "@/lib/services/upsert-supplier-owned-offer";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { isSupplierCommerceAuthenticationSupported } from "@/lib/services/supplier-workspace-api-availability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!isSupplierCommerceAuthenticationSupported()) return NextResponse.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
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

const MAX_BODY_BYTES = 8192;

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

export async function POST(request: NextRequest) {
  if (!isSupplierCommerceAuthenticationSupported()) return NextResponse.json({ saved: false }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!hasTrustedRequestOrigin(request)) return NextResponse.json({ saved: false }, {
    status: 403, headers: { "Cache-Control": "no-store" },
  });
  const session = await resolveSupplierCommerceSession(
    db,
    request.cookies.get(SUPPLIER_SESSION_COOKIE)?.value,
  );
  if (!session) return NextResponse.json({ saved: false }, {
    status: 401, headers: { "Cache-Control": "no-store" },
  });
  if (!session.membership.capabilities.includes("OFFER_WRITE")) {
    return NextResponse.json({ saved: false }, {
      status: 403, headers: { "Cache-Control": "no-store" },
    });
  }
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ saved: false }, { status: 415, headers: { "Cache-Control": "no-store" } });
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return NextResponse.json({ saved: false }, { status: 413, headers: { "Cache-Control": "no-store" } });
  }
  let data: Record<string, unknown>;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return NextResponse.json({ saved: false }, { status: 413, headers: { "Cache-Control": "no-store" } });
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
    data = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ saved: false }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const priceValidUntil = typeof data.priceValidUntil === "string" ? new Date(data.priceValidUntil) : null;
  if (typeof data.productId !== "string" || typeof data.unitCostMinor !== "number" ||
      typeof data.minimumOrderQtyMilli !== "number" || typeof data.leadTimeHours !== "number" ||
      typeof data.available !== "boolean" || typeof data.availableQuantityMilli !== "number" ||
      typeof data.coldChainCapable !== "boolean" ||
      (data.capacityQuantityMilli !== undefined && typeof data.capacityQuantityMilli !== "number") ||
      (data.supplierSku !== undefined && typeof data.supplierSku !== "string") ||
      !priceValidUntil || !Number.isFinite(priceValidUntil.getTime())) {
    return NextResponse.json({ saved: false }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const result = await upsertSupplierOwnedOffer(db, {
      session,
      productId: data.productId,
      supplierSku: data.supplierSku as string | undefined,
      unitCostMinor: data.unitCostMinor,
      minimumOrderQtyMilli: data.minimumOrderQtyMilli,
      leadTimeHours: data.leadTimeHours,
      available: data.available,
      availableQuantityMilli: data.availableQuantityMilli,
      capacityQuantityMilli: data.capacityQuantityMilli as number | undefined,
      coldChainCapable: data.coldChainCapable,
      priceValidUntil,
    });
    return NextResponse.json({ saved: true, offerId: result.offerId, created: result.created }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof SupplierOwnedOfferRejectedError) {
      return NextResponse.json({ saved: false }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    return NextResponse.json({ saved: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
