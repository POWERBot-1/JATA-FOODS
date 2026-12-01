// Server-only implementation: import exclusively from getServerSideProps or the server-only wrapper.
import { collections } from "@/lib/marketplace-collections";
import type { CollectionResult } from "@/lib/collection-data-types";

export function parseCollectionPage(value: string | string[] | undefined | null): number {
  const page = typeof value === "string" ? Number(value) : 1;
  return Number.isSafeInteger(page) && page >= 1 && page <= 10000 ? page : 1;
}

export async function loadCollection(slug: string, page: number, databaseStarted: () => void): Promise<CollectionResult | null> {
  const collection = collections.find(item => item.slug === slug);
  if (!collection) throw new Error("Unknown collection");
  if (!process.env.DATABASE_URL) return null;
  const [{ collectionDb }, { listMarketplaceProducts }] = await Promise.all([import("@/lib/collection-db-node"), import("@/lib/services/marketplace-catalogue")]);
  // Do not return internal SKU, description or supplier/fulfilment data in the JSON endpoint.
  // Mark before acquiring a client or issuing SQL: a rejected read may leave
  // remote work running, and must not be mistaken for confirmed termination.
  databaseStarted();
  const result = await listMarketplaceProducts(collectionDb(), { search: collection.term, page, pageSize: 12 });
  return { hasMore: result.hasMore, items: result.items.map(({ id, name, category, baseUnit, packDescription, price }) => ({ id, name, category, baseUnit, packDescription, price })) };
}
