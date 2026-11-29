import type { MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";

// Editorial photographs are not photographs of listed SKUs or their suppliers.
export const collections = [
  { slug: "fresh-produce", name: "Fresh produce", detail: "Colour for every kitchen", term: "tomato", image: "/images/tomatoes.jpg", alt: "Ripe red tomatoes", pattern: /tomato/i },
  { slug: "poultry", name: "Poultry", detail: "The centre of a good meal", term: "chicken", image: "/images/chicken.jpg", alt: "Raw chicken with rosemary", pattern: /chicken/i },
  { slug: "eggs", name: "Eggs", detail: "Everyday kitchen essentials", term: "egg", image: "/images/eggs.jpg", alt: "Brown eggs in a tray", pattern: /\beggs?\b/i },
  { slug: "pantry-staples", name: "Pantry staples", detail: "The things you reach for most", term: "rice", image: "/images/rice.jpg", alt: "Rice on a wooden spoon", pattern: /\brice\b/i },
  { slug: "root-vegetables", name: "Root vegetables", detail: "For meals made to share", term: "potato", image: "/images/potatoes.jpg", alt: "A pile of potatoes", pattern: /potato/i },
] as const;
export function editorialPhoto(product: MarketplaceProductCard) {
  return collections.find((collection) => collection.pattern.test(product.name)) ?? null;
}
