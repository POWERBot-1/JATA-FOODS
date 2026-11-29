/** Static editorial registry only. This is not an upload or supplier verification system. */
export type ImageProvenance = {
  kind: "editorial" | "supplier-submitted" | "independently-verified-product";
  src: string;
  alt: string;
  source: { page: string; creator: string };
  permission: { basis: "pexels-license" | "pexels-free-use" | "supplier-permission" | "unknown"; evidence: string | null };
  verification: "not-product-verified" | "unverified" | "independently-verified";
  review: "editorial-source-recorded" | "pending" | "rejected" | "approved";
  supplierId: string | null;
  productId: string | null;
  dimensions: { width: number; height: number };
  focalPoint: string;
};

/** Attribution is not evidence that the photograph depicts a listed SKU or supplier. */
export const editorialImages = {
  market: { kind: "editorial", src: "/images/market.jpg", alt: "Fresh vegetables at a market", source: { page: "https://www.pexels.com/photo/vibrant-farmer-s-market-fresh-vegetables-display-31930012/", creator: "Magda Ehlers" }, dimensions: { width: 1125, height: 750 }, focalPoint: "50% 50%" },
  tomatoes: { kind: "editorial", src: "/images/tomatoes-pixabay-533280.jpg", alt: "Ripe red tomatoes", source: { page: "https://www.pexels.com/photo/pile-of-red-tomatoes-533280/", creator: "Pixabay" }, dimensions: { width: 1124, height: 750 }, focalPoint: "50% 50%" },
  chicken: { kind: "editorial", src: "/images/chicken.jpg", alt: "Raw chicken with rosemary", source: { page: "https://www.pexels.com/photo/chicken-meat-on-white-ceramic-plate-5769384/", creator: "Leeloo The First" }, dimensions: { width: 500, height: 334 }, focalPoint: "50% 50%" },
  eggs: { kind: "editorial", src: "/images/eggs.jpg", alt: "Brown eggs in a tray", source: { page: "https://www.pexels.com/photo/brown-eggs-on-a-tray-10111498/", creator: "Engin Akyurt" }, dimensions: { width: 500, height: 333 }, focalPoint: "50% 50%" },
  rice: { kind: "editorial", src: "/images/rice.jpg", alt: "Rice on a wooden spoon", source: { page: "https://www.pexels.com/photo/photo-of-rice-on-wooden-spoon-4110260/", creator: "Polina Tankilevitch" }, dimensions: { width: 500, height: 750 }, focalPoint: "50% 50%" },
  potatoes: { kind: "editorial", src: "/images/potatoes.jpg", alt: "A pile of potatoes", source: { page: "https://www.pexels.com/photo/mound-of-potatoes-26859575/", creator: "Doğan Alpaslan Demir" }, dimensions: { width: 500, height: 333 }, focalPoint: "50% 50%" },
} as const;

/** Supplier association and proof fields are deliberately absent for editorial records. */
export function editorialRecord(image: (typeof editorialImages)[keyof typeof editorialImages]): ImageProvenance {
  return { ...image, permission: image.src === editorialImages.tomatoes.src ? { basis: "pexels-free-use", evidence: "https://www.pexels.com/creative-commons-images/" } : { basis: "pexels-license", evidence: "https://www.pexels.com/license/" }, verification: "not-product-verified", review: "editorial-source-recorded", supplierId: null, productId: null };
}

/** No externally submitted or purported verified image may be published by this registry. */
export function isPublishableEditorial(image: ImageProvenance): boolean {
  return Object.values(editorialImages).some((entry) => {
    const known = editorialRecord(entry);
    return JSON.stringify(known) === JSON.stringify(image);
  });
}
