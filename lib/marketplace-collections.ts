import { editorialImages } from "@/lib/image-provenance";
import type { MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";

// Editorial photographs are not photographs of listed SKUs or their suppliers.
export const collections = [
  { slug: "fresh-produce", name: "Fresh produce", detail: "Colour for every kitchen", term: "tomato", image: editorialImages.tomatoes.src, alt: editorialImages.tomatoes.alt, focalPoint: editorialImages.tomatoes.focalPoint, pattern: /tomato/i },
  { slug: "poultry", name: "Poultry", detail: "The centre of a good meal", term: "chicken", image: editorialImages.chicken.src, alt: editorialImages.chicken.alt, focalPoint: editorialImages.chicken.focalPoint, pattern: /chicken/i },
  { slug: "eggs", name: "Eggs", detail: "Everyday kitchen essentials", term: "egg", image: editorialImages.eggs.src, alt: editorialImages.eggs.alt, focalPoint: editorialImages.eggs.focalPoint, pattern: /\beggs?\b/i },
  { slug: "pantry-staples", name: "Pantry staples", detail: "The things you reach for most", term: "rice", image: editorialImages.rice.src, alt: editorialImages.rice.alt, focalPoint: editorialImages.rice.focalPoint, pattern: /\brice\b/i },
  { slug: "root-vegetables", name: "Root vegetables", detail: "For meals made to share", term: "potato", image: editorialImages.potatoes.src, alt: editorialImages.potatoes.alt, focalPoint: editorialImages.potatoes.focalPoint, pattern: /potato/i },
] as const;
export function editorialPhoto(product: Pick<MarketplaceProductCard, "name">) {
  return collections.find((collection) => collection.pattern.test(product.name)) ?? null;
}
