import type { MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";

// Only fields rendered on the public collection page cross the client boundary.
export type CollectionProduct = Pick<MarketplaceProductCard, "id" | "name" | "category" | "baseUnit" | "packDescription" | "price">;
export type CollectionResult = { items: CollectionProduct[]; hasMore: boolean };
export type CollectionPayload = { version: 1; slug: string; page: number; result: CollectionResult | null };
