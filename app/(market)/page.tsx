import { editorialImages } from "@/lib/image-provenance";
import { CollectionNavigation } from "@/components/collection-navigation";
import Image from "next/image";
import Link from "next/link";
import type { MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";
import { collections } from "@/lib/marketplace-collections";
import { ProductCard } from "@/components/marketplace-product-card";

export const dynamic = "force-dynamic";

function catalogueUrl(q: string, category: string, page = 1) {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (category) params.set("category", category);
  if (page > 1) params.set("page", String(page));
  return `/?${params.toString()}#catalogue`;
}
export default async function Home({ searchParams }: { searchParams: Promise<{ q?: string | string[]; category?: string | string[]; page?: string | string[] }> }) {
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q.trim().slice(0, 100) : "";
  const category = typeof params.category === "string" && /^[a-z0-9-]{1,80}$/.test(params.category) ? params.category : "";
  const rawPage = typeof params.page === "string" ? Number(params.page) : 1;
  const page = Number.isSafeInteger(rawPage) && rawPage >= 1 && rawPage <= 10000 ? rawPage : 1;
  let catalogue: { items: MarketplaceProductCard[]; hasMore: boolean } | null = null;
  let categories: Array<{ name: string; slug: string }> = [];
  if (process.env.DATABASE_URL) {
    try {
      const [{ db }, { listMarketplaceCategories, listMarketplaceProducts }] = await Promise.all([import("@/lib/db"), import("@/lib/services/marketplace-catalogue")]);
      const [productsResult, categoriesResult] = await Promise.allSettled([
        listMarketplaceProducts(db, { search: q, categorySlug: category, page, pageSize: 12 }),
        listMarketplaceCategories(db),
      ]);
      if (productsResult.status === "fulfilled") catalogue = productsResult.value;
      if (categoriesResult.status === "fulfilled") categories = categoriesResult.value;
    } catch { /* No fallback prices or stock claims when the catalogue is unavailable. */ }
  }
  return (
    <CollectionNavigation><main className="market">
      <a className="skip-link" href="#hero-heading">Skip to main content</a>
      <div className="announcement">A BETTER WAY TO STOCK YOUR KITCHEN <span>✳</span> KENYA</div>
      <header className="site-header wrap">
        <Link className="brand" href="/" aria-label="JATA FOODS home"><span className="brand-mark">j<span>.</span></span><span>JATA <b>FOODS</b><small>GOOD FOOD, GOOD BUSINESS.</small></span></Link>
        <nav className="main-nav" aria-label="Main navigation"><a href="#collections">Explore</a><a href="#business">For business</a><a href="#suppliers">For suppliers</a><Link href="/whatsapp">WhatsApp</Link><Link href="/account">Buyer account</Link></nav>
        <a className="header-cta" href="#catalogue">Explore the catalogue <span>↗</span></a><details className="mobile-menu"><summary>Menu</summary><nav aria-label="Mobile navigation"><a href="#collections">Explore</a><a href="#business">For business</a><a href="#suppliers">For suppliers</a><a href="#catalogue">Search catalogue</a><Link href="/whatsapp">WhatsApp entry</Link><Link href="/account">Buyer account</Link></nav></details>
      </header>
      <section className="hero wrap" aria-labelledby="hero-heading">
        <div className="hero-copy"><div className="overline"><span className="dot" /> YOUR KITCHEN. OUR SUPPLY.</div><h1 id="hero-heading" tabIndex={-1}>Good food.<br /><em>Better business.</em></h1><p>From everyday essentials to the ingredients that keep kitchens moving. Discover a more thoughtful way to source food.</p><div className="hero-actions"><a className="button light" href="#collections">Explore the market <span>↗</span></a><a className="text-link" href="#business">Shopping for a business? <span>→</span></a></div><div className="hero-note"><span>✳</span> Made for the way Kenya eats & works</div></div>
        <div className="hero-photo"><Image src={editorialImages.market.src} alt={editorialImages.market.alt} fill priority sizes="(max-width: 900px) 100vw, 60vw" /><span className="editorial-label">Editorial photo · not a JATA supplier</span><div className="photo-badge"><span>THE JATA WAY</span><strong>Food worth<br />gathering around.</strong><i>✳</i></div></div>
      </section>
      <div className="benefit-strip wrap"><div><b>01</b><span>Everyday essentials<small>Explore by category</small></span></div><div><b>02</b><span>Built for business<small>Discover wholesale sourcing</small></span></div><div><b>03</b><span>WhatsApp first<small>Ordering is not yet enabled</small></span></div><div><b>04</b><span>Thoughtful delivery<small>Details confirmed before ordering</small></span></div></div>
      <section className="section wrap" id="collections"><div className="section-head"><div><div className="overline green">THE GOOD STUFF</div><h2>Find your favourites<span>.</span></h2><p>Explore the ingredients that make a kitchen feel like yours.</p></div><a className="subtle-link" href="#catalogue">See the catalogue <span>↗</span></a></div>
        <div className="collection-grid">{collections.map((c, i) => <a key={c.name} className={`collection collection-${i}`} href={`/collections/${c.slug}`} aria-label={`Explore ${c.name}`}><div className="collection-image"><Image src={c.image} style={{ objectPosition: c.focalPoint }} alt="" fill sizes="(max-width: 640px) 80vw, (max-width: 900px) 55vw, 32vw" /><span className="image-arrow" aria-hidden="true">↗</span></div><span className="collection-no">0{i + 1} / EXPLORE</span><h3>{c.name}</h3><p>{c.detail}</p></a>)}</div><p className="photo-disclaimer">Photography is illustrative and does not represent specific products or suppliers.</p>
      </section>
      <section className="catalogue-section" id="catalogue"><div className="wrap"><div className="section-head"><div><div className="overline green">THE MARKETPLACE</div><h2>Discover what&apos;s listed<span>.</span></h2><p>Search the published catalogue. Prices and availability can change.</p></div></div><form className="search-form" action="/#catalogue" method="get"><label htmlFor="search">Search the catalogue</label><div className="search-row"><span aria-hidden="true">⌕</span><input id="search" type="search" name="q" maxLength={100} defaultValue={q} placeholder="Try chicken, rice or eggs" /><button type="submit">Search <span>→</span></button></div><div className="catalogue-filters"><label htmlFor="category">Filter by category</label><select id="category" name="category" defaultValue={category}><option value="">All categories</option>{categories.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}</select>{(q || category) && <Link href="/#catalogue" className="clear-filters">Clear filters</Link>}</div></form>
        {!catalogue ? <div className="empty"><span className="empty-star">✳</span><div><h3>The catalogue isn&apos;t available right now.</h3><p>No product, price or availability information is being invented here. Please check back later.</p></div></div> : catalogue.items.length === 0 ? <div className="empty"><span className="empty-star">✳</span><div><h3>No listings found{q ? ` for “${q}”` : " yet"}.</h3><p>Try another search or explore all published listings.</p><Link href="/#catalogue">Clear search →</Link></div></div> : <><div className="results-heading"><span>{q ? `Results for “${q}”` : "Published listings"}{category ? ` · ${categories.find((item) => item.slug === category)?.name ?? "Selected category"}` : ""}</span><span>Page {page}</span></div><div className="product-grid">{catalogue.items.map((p) => <ProductCard key={p.id} product={p} />)}</div><nav className="pagination" aria-label="Catalogue pages">{page > 1 && <a href={catalogueUrl(q, category, page - 1)}>← Previous</a>}{catalogue.hasMore && <a href={catalogueUrl(q, category, page + 1)}>Next →</a>}</nav></>}
        <p className="catalogue-note">Published standard prices only. Buyer-specific pricing and checkout are not available here. No order is placed by browsing.</p></div></section>
      <section className="journeys wrap" id="business"><div className="journey-copy"><div className="overline">FOR BUSINESSES & BIG IDEAS</div><h2>Big kitchen energy<span>.</span></h2><p>From hospitality teams to neighbourhood businesses, better meals start with a better plan. Explore the catalogue as we build a wholesale experience around your needs.</p><a href="#catalogue" className="button dark">Explore wholesale <span>↗</span></a><small>Quotes and ordering are not yet enabled.</small></div><div className="journey-image"><Image src={editorialImages.kitchenProduce.src} style={{ objectPosition: editorialImages.kitchenProduce.focalPoint }} alt={editorialImages.kitchenProduce.alt} fill sizes="(max-width: 900px) 100vw, 60vw" /><span className="editorial-label">Editorial photo · not a product photograph</span></div></section>
      <section className="retail wrap"><div><div className="overline green">FOR YOUR EVERYDAY</div><h2>For home, too<span>.</span></h2><p>Find inspiration for your table and explore everyday ingredients in the catalogue.</p></div><a href="#collections" className="outline-button">Explore everyday food <span>↗</span></a></section>
      <section className="supplier-section wrap" id="suppliers"><div><span className="overline">GROW WITH JATA</span><h2>Good food starts<br />with good people<span>.</span></h2><p>Are you a producer, wholesaler or food supplier? Tell us about your business through our supplier application.</p><a href="/suppliers/apply" className="button light">Apply to be a supplier <span>↗</span></a></div><div className="supplier-side"><span>✳</span><p>Let&apos;s build something<br /><em>good together.</em></p><small>Applications are reviewed; submission does not imply approval or a purchase commitment.</small></div></section>
      <footer className="site-footer wrap"><div><Link className="footer-brand" href="/">JATA <span>FOODS</span></Link><p>Your kitchen. Our supply.</p></div><div><b>EXPLORE</b><a href="#collections">Categories</a><a href="#catalogue">Catalogue</a><a href="#business">For business</a></div><div><b>PARTNER</b><a href="/suppliers/apply">Supplier application</a><a href="#suppliers">Our network</a></div><div><b>PLEASE NOTE</b><p>Engineering preview. Ordering, delivery and payments are not enabled here.</p><p>Editorial photography is illustrative. <a href="/image-credits">Photo credits</a></p></div><div className="footer-bottom">© JATA FOODS <span>KENYA · BUILT WITH CARE</span></div></footer>
    </main></CollectionNavigation>
  );
}
