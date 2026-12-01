import Image from "next/image";
import Link from "next/link";
import type { MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";
import { editorialPhoto } from "@/lib/marketplace-collections";

export function ProductCard({ product }: { product: Pick<MarketplaceProductCard, "id" | "name" | "category" | "baseUnit" | "packDescription" | "price"> }) {
  const photo = editorialPhoto(product);
  return <article className="product">{photo ? <div className="product-image"><Image src={photo.image} style={{ objectPosition: photo.focalPoint }} alt="" fill sizes="(max-width: 640px) 55vw, (max-width: 900px) 38vw, 29vw" /><span>Editorial photo · not this product</span></div> : <div className="product-image no-photo"><span>Product photo not available</span></div>}
    <div className="product-body"><div className="product-category">{product.category.name}</div><h3>{product.name}</h3><p>{product.packDescription || `Per ${product.baseUnit}`}</p><strong>{product.price.currency} {product.price.unitPrice} <small className="price-unit">/ {product.baseUnit}</small></strong><small>Minimum {product.price.minimumQty} {product.baseUnit} · Availability to be confirmed</small><Link href={`/products/${encodeURIComponent(product.id)}`} className="product-action">View product details<span className="sr-only">: {product.name}</span> <span aria-hidden="true">↗</span></Link></div>
  </article>;
}
