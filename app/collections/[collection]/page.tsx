import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { collections } from "@/lib/marketplace-collections";
import type { MarketplaceCatalogueResult } from "@/lib/services/marketplace-catalogue";
import { ProductCard } from "@/components/marketplace-product-card";

export const dynamic = "force-dynamic";
export default async function CollectionPage({ params, searchParams }: { params: Promise<{ collection: string }>; searchParams: Promise<{ page?: string | string[] }> }) {
  const { collection: slug } = await params;
  const collection = collections.find((item) => item.slug === slug);
  if (!collection) notFound();
  const query = await searchParams;
  const rawPage = typeof query.page === "string" ? Number(query.page) : 1;
  const page = Number.isSafeInteger(rawPage) && rawPage >= 1 && rawPage <= 10000 ? rawPage : 1;
  let result: MarketplaceCatalogueResult | null = null;
  if (process.env.DATABASE_URL) {
    const [{ db }, { listMarketplaceProducts }] = await Promise.all([import("@/lib/db"), import("@/lib/services/marketplace-catalogue")]);
    // An unexpected database failure must retain its HTTP 500, not masquerade as success.
    result = await listMarketplaceProducts(db, { search: collection.term, page, pageSize: 12 });
  }
  return <main className="detail-page collection-page">
    <div className="announcement">A BETTER WAY TO STOCK YOUR KITCHEN <span>✳</span> KENYA</div>
    <header className="site-header wrap"><Link className="brand" href="/" aria-label="JATA FOODS home"><span className="brand-mark">j<span>.</span></span><span>JATA <b>FOODS</b><small>GOOD FOOD, GOOD BUSINESS.</small></span></Link><Link href="/#collections" className="detail-back">← All collections</Link></header>
    <div className="wrap"><nav className="breadcrumbs" aria-label="Breadcrumb"><Link href="/">Home</Link><span>/</span><Link href="/#collections">Collections</Link><span>/</span><span aria-current="page">{collection.name}</span></nav>
      <section className="collection-hero"><div className="collection-hero-copy"><div className="overline">THE JATA MARKET / DISCOVER</div><h1>{collection.name}<span>.</span></h1><p>{collection.detail}. Explore published listings for your kitchen, whether you&apos;re buying for home or business.</p><a className="button light" href="#collection-listings">Explore listings <span>↘</span></a></div><div className="collection-hero-image"><Image src={collection.image} style={{ objectPosition: collection.focalPoint }} alt={collection.alt} fill priority sizes="(max-width: 760px) 100vw, 55vw" /><span>Editorial photo · not a product or supplier photograph</span></div></section>
      <section className="collection-listings" id="collection-listings"><div className="section-head"><div><div className="overline green">PUBLISHED CATALOGUE</div><h2>Explore the listings<span>.</span></h2><p>This discovery collection searches for “{collection.term}”; it may not include every related item.</p></div><Link className="subtle-link" href="/#catalogue">Search everything <span>↗</span></Link></div>
        {!result ? <div className="empty"><div><h3>The catalogue isn&apos;t available right now.</h3><p>Prices and availability are not shown when the catalogue cannot be loaded.</p></div></div> : result.items.length === 0 ? <div className="empty"><div><h3>{page > 1 ? "No listings on this page." : `No listings found for “${collection.term}” yet.`}</h3><p>{page > 1 ? "Try an earlier page or search the full catalogue." : "Try another collection or search the full catalogue."}</p><Link href="/#catalogue">Search the catalogue →</Link></div></div> : <><div className="results-heading"><span>Published standard prices</span><span>Page {page}</span></div><div className="product-grid">{result.items.map((product) => <ProductCard key={product.id} product={product} />)}</div><nav className="pagination" aria-label="Collection pages">{page > 1 && <Link href={`/collections/${slug}?page=${page - 1}#collection-listings`}>← Previous</Link>}{result.hasMore && <Link href={`/collections/${slug}?page=${page + 1}#collection-listings`}>Next →</Link>}</nav></>}
        <p className="catalogue-note">Editorial photographs are illustrative, not product images. Prices and availability can change; no order or reservation is placed here.</p></section>
    </div><footer className="detail-footer wrap"><span>JATA FOODS · KENYA</span><Link href="/image-credits">Editorial photo credits</Link></footer>
  </main>;
}
