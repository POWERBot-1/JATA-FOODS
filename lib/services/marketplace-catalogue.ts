import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { lockBuyerAuthorization } from "./buyer-authorization-transaction";

export interface MarketplaceCatalogueInput {
  buyerId?: string | null;
  productId?: string;
  search?: string;
  categorySlug?: string;
  page?: number;
  pageSize?: number;
  now?: Date;
}

export interface MarketplaceProductCard {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  category: { name: string; slug: string };
  baseUnit: string;
  packDescription: string | null;
  storageType: string;
  requiresColdChain: boolean;
  price: { unitPrice: string; currency: string; minimumQty: string };
  fulfilmentSources: Array<
    | { type: "JATA_STOCK" }
    | {
        type: "APPROVED_SUPPLIER";
        supplierName: string;
        county: string;
        locality: string;
        minimumOrderQty: string;
        leadTimeHours: number | null;
      }
  >;
}


export interface MarketplaceCategory {
  name: string;
  slug: string;
}

/**
 * Return only categories with at least one currently publishable product.
 * This is a public discovery facet: it exposes no buyer-specific prices,
 * private supplier records, or stock quantities.
 */
export async function listMarketplaceCategories(
  db: PrismaClient | Prisma.TransactionClient,
  now = new Date(),
): Promise<MarketplaceCategory[]> {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid catalogue timestamp");
  return db.productCategory.findMany({
    where: {
      products: {
        some: {
          status: "ACTIVE",
          prices: {
            some: {
              isActive: true,
              validFrom: { lte: now },
              AND: [
                { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
                { buyerId: null },
              ],
            },
          },
          OR: [
            {
              supplierOffers: {
                some: {
                  available: true,
                  supplier: { status: "APPROVED" },
                  AND: [{ OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }] }],
                },
              },
            },
            {
              stockLots: {
                some: {
                  stockOwnerType: "JATA",
                  status: "AVAILABLE",
                  quantityAvailable: { gt: 0 },
                  location: { isActive: true },
                  OR: [{ expiryAt: null }, { expiryAt: { gt: now } }],
                },
              },
            },
          ],
        },
      },
    },
    select: { name: true, slug: true },
    orderBy: { name: "asc" },
  });
}

export interface MarketplaceCatalogueResult {
  items: MarketplaceProductCard[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * Public-safe marketplace read model.
 *
 * Only ACTIVE products with a currently valid published standard price and
 * at least one eligible fulfilment source are returned. Buyer-specific pricing
 * is unavailable until a reviewed buyer identity and tenant boundary exists.
 * Supplier acquisition cost and private supplier contact/document fields are
 * deliberately excluded from the response.
 */
export async function listMarketplaceProducts(
  db: PrismaClient | Prisma.TransactionClient,
  input: MarketplaceCatalogueInput = {},
): Promise<MarketplaceCatalogueResult> {
  const now = input.now ?? new Date();
  const productId = input.productId;
  const search = input.search?.trim() ?? "";
  const categorySlug = input.categorySlug?.trim() ?? "";
  if (input.buyerId !== undefined && input.buyerId !== null) {
    throw new Error("Buyer-scoped catalogue is unavailable");
  }
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 20;

  if (!Number.isFinite(now.getTime())) throw new Error("Invalid catalogue timestamp");
  if (search.length > 100) throw new Error("Search query is too long");
  if (categorySlug.length > 80) throw new Error("Category filter is too long");
  if (productId !== undefined && (typeof productId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(productId))) throw new Error("Invalid product ID");
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
    throw new Error("Invalid catalogue page");
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 40) {
    throw new Error("Invalid catalogue page size");
  }

  const applicableBuyerPrices = [{ buyerId: null }];
  const rows = await db.product.findMany({
    where: {
      status: "ACTIVE",
      ...(productId ? { id: productId } : {}),
      prices: {
        some: {
          isActive: true,
          validFrom: { lte: now },
          AND: [
            { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
            { OR: applicableBuyerPrices },
          ],
        },
      },
      OR: [
        {
          supplierOffers: {
            some: {
              available: true,
              supplier: { status: "APPROVED" },
              AND: [{ OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }] }],
            },
          },
        },
        {
          stockLots: {
            some: { stockOwnerType: "JATA", status: "AVAILABLE", quantityAvailable: { gt: 0 }, location: { isActive: true },
              OR: [{ expiryAt: null }, { expiryAt: { gt: now } }] },
          },
        },
      ],
      ...(categorySlug ? { category: { slug: categorySlug } } : {}),
      ...(search
        ? {
            AND: [{
              OR: [
                { name: { contains: search, mode: "insensitive" } },
                { sku: { contains: search, mode: "insensitive" } },
                { description: { contains: search, mode: "insensitive" } },
              ],
            }],
          }
        : {}),
    },
    include: {
      category: { select: { name: true, slug: true } },
      prices: {
        where: {
          isActive: true,
          validFrom: { lte: now },
          AND: [
            { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
            { OR: applicableBuyerPrices },
          ],
        },
        select: { buyerId: true, unitPrice: true, currency: true, minimumQty: true, validFrom: true },
        orderBy: { validFrom: "desc" },
      },
      supplierOffers: {
        where: {
          available: true,
          supplier: { status: "APPROVED" },
          AND: [{ OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }] }],
        },
        select: {
          minimumOrderQty: true,
          leadTimeHours: true,
          supplier: { select: { tradingName: true, legalName: true, county: true, locality: true } },
        },
      },
      stockLots: {
        where: { stockOwnerType: "JATA", status: "AVAILABLE", quantityAvailable: { gt: 0 }, location: { isActive: true },
          OR: [{ expiryAt: null }, { expiryAt: { gt: now } }] },
        select: { id: true },
        take: 1,
      },
    },
    orderBy: [{ name: "asc" }, { sku: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize + 1,
  });

  const hasMore = rows.length > pageSize;
  const visibleRows = rows.slice(0, pageSize);
  const items = visibleRows.map((product) => {
    const selectedPrice = product.prices.filter((price) => price.buyerId === null)
      .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime())[0];

    if (!selectedPrice) throw new Error("Catalogue query returned a product without a valid price");

    const fulfilmentSources: MarketplaceProductCard["fulfilmentSources"] = [];
    if (product.stockLots.length > 0) fulfilmentSources.push({ type: "JATA_STOCK" });
    for (const offer of product.supplierOffers) {
      fulfilmentSources.push({
        type: "APPROVED_SUPPLIER",
        supplierName: offer.supplier.tradingName || offer.supplier.legalName,
        county: offer.supplier.county,
        locality: offer.supplier.locality,
        minimumOrderQty: offer.minimumOrderQty.toString(),
        leadTimeHours: offer.leadTimeHours,
      });
    }

    return {
      id: product.id,
      sku: product.sku,
      name: product.name,
      description: product.description,
      category: product.category,
      baseUnit: product.baseUnit,
      packDescription: product.packDescription,
      storageType: product.storageType,
      requiresColdChain: product.requiresColdChain,
      price: {
        unitPrice: selectedPrice.unitPrice.toString(),
        currency: selectedPrice.currency,
        minimumQty: selectedPrice.minimumQty.toString(),
      },
      fulfilmentSources,
    };
  });

  return { items, page, pageSize, hasMore };
}


export interface BuyerMarketplaceCatalogueInput {
  tenantId: string;
  sessionToken: string;
  search?: string;
  categorySlug?: string;
  page?: number;
  pageSize?: number;
}

type BuyerCatalogueScope = {
  buyerId: string;
  now: Date;
};

function validateBuyerCatalogueFilters(input: { search?: string; categorySlug?: string; page?: number; pageSize?: number }) {
  const search = input.search?.trim() ?? "";
  const categorySlug = input.categorySlug?.trim() ?? "";
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 20;
  if (search.length > 100) throw new Error("Search query is too long");
  if (categorySlug.length > 80) throw new Error("Category filter is too long");
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new Error("Invalid catalogue page");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 40) throw new Error("Invalid catalogue page size");
  return { search, categorySlug, page, pageSize };
}

/** Single buyer-scoped catalogue query/mapping used by both native channels. */
export async function listBuyerMarketplaceProductsForLockedScope(
  tx: Prisma.TransactionClient,
  scope: BuyerCatalogueScope,
  input: { search?: string; categorySlug?: string; page?: number; pageSize?: number; productIds?: string[] },
): Promise<MarketplaceCatalogueResult> {
  const { search, categorySlug, page, pageSize } = validateBuyerCatalogueFilters(input);
  if (input.productIds && (input.productIds.length > 40 || input.productIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)))) {
    throw new Error("Invalid product filter");
  }
  const now = scope.now;
  const validPrice = {
    isActive: true,
    currency: "KES",
    validFrom: { lte: now },
    AND: [{ OR: [{ validUntil: null }, { validUntil: { gt: now } }] }],
  };
  const buyerPriceScope = [{ buyerId: scope.buyerId }, { buyerId: null }];
  const rows = await tx.product.findMany({
    where: {
      status: "ACTIVE",
      ...(input.productIds ? { id: { in: input.productIds } } : {}),
      prices: { some: { ...validPrice, OR: buyerPriceScope } },
      OR: [
        {
          supplierOffers: {
            some: {
              available: true,
              supplier: { status: "APPROVED" },
              AND: [{ OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }] }],
            },
          },
        },
        {
          stockLots: {
            some: {
              stockOwnerType: "JATA",
              status: "AVAILABLE",
              quantityAvailable: { gt: 0 },
              location: { isActive: true },
              OR: [{ expiryAt: null }, { expiryAt: { gt: now } }],
            },
          },
        },
      ],
      ...(categorySlug ? { category: { slug: categorySlug } } : {}),
      ...(search ? { AND: [{ OR: [
        { name: { contains: search, mode: "insensitive" } },
        { sku: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
      ] }] } : {}),
    },
    include: {
      category: { select: { name: true, slug: true } },
      prices: {
        where: { ...validPrice, OR: buyerPriceScope },
        select: { buyerId: true, unitPrice: true, currency: true, minimumQty: true, validFrom: true },
        orderBy: { validFrom: "desc" },
      },
      supplierOffers: {
        where: {
          available: true,
          supplier: { status: "APPROVED" },
          AND: [{ OR: [{ priceValidUntil: null }, { priceValidUntil: { gt: now } }] }],
        },
        select: {
          minimumOrderQty: true,
          leadTimeHours: true,
          supplier: { select: { tradingName: true, legalName: true, county: true, locality: true } },
        },
      },
      stockLots: {
        where: {
          stockOwnerType: "JATA",
          status: "AVAILABLE",
          quantityAvailable: { gt: 0 },
          location: { isActive: true },
          OR: [{ expiryAt: null }, { expiryAt: { gt: now } }],
        },
        select: { id: true },
        take: 1,
      },
    },
    orderBy: [{ name: "asc" }, { sku: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize + 1,
  });
  const hasMore = rows.length > pageSize;
  const items = rows.slice(0, pageSize).map((product) => {
    const prices = [...product.prices].sort((a, b) => {
      const aSpecific = a.buyerId === scope.buyerId ? 1 : 0;
      const bSpecific = b.buyerId === scope.buyerId ? 1 : 0;
      return bSpecific - aSpecific || b.validFrom.getTime() - a.validFrom.getTime();
    });
    const selectedPrice = prices[0];
    if (!selectedPrice) throw new Error("Buyer catalogue query returned a product without a valid price");
    const fulfilmentSources: MarketplaceProductCard["fulfilmentSources"] = [];
    if (product.stockLots.length > 0) fulfilmentSources.push({ type: "JATA_STOCK" });
    for (const offer of product.supplierOffers) {
      fulfilmentSources.push({
        type: "APPROVED_SUPPLIER",
        supplierName: offer.supplier.tradingName || offer.supplier.legalName,
        county: offer.supplier.county,
        locality: offer.supplier.locality,
        minimumOrderQty: offer.minimumOrderQty.toString(),
        leadTimeHours: offer.leadTimeHours,
      });
    }
    return {
      id: product.id,
      sku: product.sku,
      name: product.name,
      description: product.description,
      category: product.category,
      baseUnit: product.baseUnit,
      packDescription: product.packDescription,
      storageType: product.storageType,
      requiresColdChain: product.requiresColdChain,
      price: {
        unitPrice: selectedPrice.unitPrice.toString(),
        currency: selectedPrice.currency,
        minimumQty: selectedPrice.minimumQty.toString(),
      },
      fulfilmentSources,
    };
  });
  return { items, page, pageSize, hasMore };
}

/** Authenticated website buyer catalogue. */
export async function listBuyerMarketplaceProducts(
  db: PrismaClient,
  input: BuyerMarketplaceCatalogueInput,
): Promise<MarketplaceCatalogueResult> {
  validateBuyerCatalogueFilters(input);
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(
      tx, input.sessionToken, input.tenantId, undefined, "CATALOGUE_READ",
    );
    return listBuyerMarketplaceProductsForLockedScope(tx, { buyerId: authorization.tenant.buyerId, now: authorization.checkedAt }, input);
  });
}
