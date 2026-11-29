import { notFound } from "next/navigation";
import { collections } from "@/lib/marketplace-collections";
import { loadCollection, parseCollectionPage } from "@/lib/collection-data";
import { boundedCollectionRead } from "@/lib/collection-read-boundary";
import { CollectionView } from "@/components/collection-view";

export const dynamic = "force-dynamic";
export default async function CollectionPage({ params, searchParams }: { params: Promise<{ collection: string }>; searchParams: Promise<{ page?: string | string[] }> }) {
  const { collection: slug } = await params;
  if (!collections.some(item => item.slug === slug)) notFound();
  const page = parseCollectionPage((await searchParams).page);
  const result = await boundedCollectionRead(() => loadCollection(slug, page));
  return <CollectionView slug={slug} page={page} result={result} />;
}
