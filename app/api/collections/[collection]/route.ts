import { boundedCollectionRead, CollectionReadBusy, CollectionReadTimeout } from "@/lib/collection-read-boundary";
import { collections } from "@/lib/marketplace-collections";
import { loadCollection, parseCollectionPage } from "@/lib/collection-data";
import type { CollectionPayload } from "@/lib/collection-data-types";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
export async function GET(request: Request, { params }: { params: Promise<{ collection: string }> }) {
  const { collection: slug } = await params;
  if (!collections.some(item => item.slug === slug)) return Response.json({ error: "not_found" }, { status: 404, headers });
  const page = parseCollectionPage(new URL(request.url).searchParams.get("page"));
  try {
    const result = await boundedCollectionRead(databaseStarted => loadCollection(slug, page, databaseStarted));
    const payload: CollectionPayload = { version: 1, slug, page, result };
    return Response.json(payload, { headers });
  } catch (error) {
    if (error instanceof CollectionReadBusy || error instanceof CollectionReadTimeout) {
      return Response.json({ error: error instanceof CollectionReadBusy ? "busy" : "timeout" }, { status: 503, headers });
    }
    // The client must not mistake an internal failure for an empty catalogue.
    return Response.json({ error: "unavailable" }, { status: 500, headers });
  }
}
