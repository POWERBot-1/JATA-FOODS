import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";
import { editorialPhoto } from "@/lib/marketplace-collections";

export const dynamic = "force-dynamic";
export const metadata = { title: "Product details | JATA FOODS", description: "Explore the JATA FOODS catalogue." };

export default async function ProductDetail({ params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(productId)) notFound();
  let item: MarketplaceProductCard | undefined;
  let unavailable = !process.env.DATABASE_URL;
  if (!unavailable) {
    try {
      const [{ db }, { listMarketplaceProducts }] = await Promise.all([import("@/lib/db"), import("@/lib/services/marketplace-catalogue")]);
      item = (await listMarketplaceProducts(db, { productId, pageSize: 1 })).items[0];
    } catch { unavailable = true; }
  }
  if (!unavailable && !item) notFound();
  const photo = item ? editorialPhoto(item) : null;
  return <main className="detail-page">
    <a className="skip-link" href="#product-content">Skip to main content</a>
    <div className="announcement">A BETTER WAY TO STOCK YOUR KITCHEN <span>✳</span> KENYA</div>
    <header className="site-header wrap"><Link className="brand" href="/" aria-label="JATA FOODS home"><span className="brand-mark">j<span>.</span></span><span>JATA <b>FOODS</b><small>GOOD FOOD, GOOD BUSINESS.</small></span></Link><Link href="/#catalogue" className="detail-back">← Back to the market</Link></header>
    <div className="wrap detail-wrap" id="product-content" tabIndex={-1}><nav className="breadcrumbs" aria-label="Breadcrumb"><Link href="/">Home</Link><span>/</span><Link href="/#catalogue">Catalogue</Link>{item && <><span>/</span><span aria-current="page">{item.name}</span></>}</nav>
      {unavailable ? <section className="detail-empty"><div className="overline green">THE MARKETPLACE</div><h1>We can&apos;t load this listing right now<span>.</span></h1><p>We haven&apos;t displayed a price or availability because the catalogue is unavailable. Please try again later.</p><Link className="button dark" href="/#catalogue">Return to catalogue <span>↗</span></Link></section> : item && <>
        <div className="detail-grid"><section className={`detail-photo${photo ? "" : " detail-photo-missing"}`} aria-label={photo ? "Editorial food photography" : "Product photograph unavailable"}>{photo ? <><Image src={photo.image} style={{ objectPosition: photo.focalPoint }} alt={photo.alt} fill priority sizes="(max-width: 760px) 150vw, (max-width: 1100px) 120vw, 65vw" /><div className="detail-photo-note"><b>EDITORIAL PHOTOGRAPH</b><span>Not a photo of this product.</span></div></> : <p>Product photograph not supplied.</p>}</section>
          <section className="detail-info"><div className="overline green">{item.category.name} / THE MARKETPLACE</div><h1>{item.name}<span>.</span></h1><p className="detail-pack">{item.packDescription || `Sold per ${item.baseUnit}`}</p><div className="detail-rule" /><div className="detail-price-label">PUBLISHED STANDARD PRICE</div><div className="detail-price">{item.price.currency} {item.price.unitPrice} <small>/ {item.baseUnit}</small></div><p className="detail-minimum">Minimum order: {item.price.minimumQty} {item.baseUnit}</p><div className="detail-availability"><span aria-hidden="true">○</span><div><strong>Availability to be confirmed</strong><p>Listing information can change. This is not a reservation or a stock guarantee.</p></div></div><button type="button" className="detail-disabled" disabled>Ordering not yet enabled</button><p className="detail-order-note">We&apos;re building a WhatsApp-first ordering experience. No order, payment or message is created here.</p></section></div>
        <section className="detail-description"><div><div className="overline green">A CLOSER LOOK</div><h2>About this listing<span>.</span></h2><p>{item.description || "A product description has not been provided."}</p></div><div className="detail-facts"><div><span>Unit</span><b>{item.baseUnit}</b></div><div><span>Pack size</span><b>{item.packDescription || "Not specified"}</b></div><div><span>Product photograph</span><b>Not supplied</b></div><div><span>Price</span><b>Standard published price; subject to change</b></div></div></section>
      </>}
    </div><footer className="detail-footer wrap"><span>JATA FOODS · KENYA</span><span>Editorial photography credits: <Link href="/image-credits">Photo credits</Link></span></footer>
  </main>;
}
