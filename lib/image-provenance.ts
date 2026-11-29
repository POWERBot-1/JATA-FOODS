/** Static editorial registry only. This is not an upload or supplier verification system. */
export type ImageProvenance = {
  kind: "editorial" | "supplier-submitted" | "independently-verified-product";
  src: string;
  alt: string;
  source: { page: string; creator: string };
  permission: { basis: "pexels-license" | "pexels-free-use" | "unsplash-license" | "supplier-permission" | "unknown"; evidence: string | null };
  verification: "not-product-verified" | "unverified" | "independently-verified";
  review: "editorial-source-recorded" | "pending" | "rejected" | "approved";
  supplierId: string | null;
  productId: string | null;
  dimensions: { width: number; height: number };
  focalPoint: string;
};

/** Attribution is not evidence that the photograph depicts a listed SKU or supplier. */
export const editorialImages = {
  market: { kind: "editorial", src: "/images/market-unsplash-Zaiuy5dKeCk.jpg", alt: "Fresh vegetables at a market", source: { page: "https://unsplash.com/photos/fresh-vegetables-on-market-stall-Zaiuy5dKeCk", creator: "Shelley Pauls" }, dimensions: { width: 3000, height: 2453 }, focalPoint: "50% 50%" },
  tomatoes: { kind: "editorial", src: "/images/tomatoes-unsplash-v4lbqPxjJ80.jpg", alt: "Ripe red tomatoes", source: { page: "https://unsplash.com/photos/fresh-ripe-tomatoes-are-packed-together-v4lbqPxjJ80", creator: "Mustafa akın" }, dimensions: { width: 3000, height: 2031 }, focalPoint: "50% 50%" },
  chicken: { kind: "editorial", src: "/images/chicken-unsplash-9zLa37VNL38.jpg", alt: "A whole raw chicken on a board", source: { page: "https://unsplash.com/photos/raw-chicken-meat-on-brown-wooden-chopping-board-9zLa37VNL38", creator: "JK Sloan" }, dimensions: { width: 3000, height: 2000 }, focalPoint: "50% 50%" },
  eggs: { kind: "editorial", src: "/images/eggs-unsplash-p1RQPfzCM5U.jpg", alt: "Brown eggs in a tray", source: { page: "https://unsplash.com/photos/seven-brown-eggs-on-tray-p1RQPfzCM5U", creator: "Hello I'm Nik" }, dimensions: { width: 3000, height: 2008 }, focalPoint: "50% 50%" },
  rice: { kind: "editorial", src: "/images/rice-unsplash-b-AYmZeowJQ.jpg", alt: "Rice and a scoop in a container", source: { page: "https://unsplash.com/photos/rice-grains-with-measuring-scoop-in-container-b-AYmZeowJQ", creator: "Matt L" }, dimensions: { width: 3000, height: 1995 }, focalPoint: "50% 50%" },
  potatoes: { kind: "editorial", src: "/images/potatoes-unsplash-nyAs_YWU3_I.jpg", alt: "A pile of potatoes", source: { page: "https://unsplash.com/photos/a-pile-of-potatoes-nyAs_YWU3_I", creator: "Daniel Dan" }, dimensions: { width: 3000, height: 2000 }, focalPoint: "50% 50%" },
} as const;

/** Supplier association and proof fields are deliberately absent for editorial records. */
export function editorialRecord(image: (typeof editorialImages)[keyof typeof editorialImages]): ImageProvenance {
  return { ...image, permission: image.source.page.startsWith("https://unsplash.com/") ? { basis: "unsplash-license", evidence: "https://unsplash.com/license" } : { basis: "pexels-license", evidence: "https://www.pexels.com/license/" }, verification: "not-product-verified", review: "editorial-source-recorded", supplierId: null, productId: null };
}

/** No externally submitted or purported verified image may be published by this registry. */
export function isPublishableEditorial(image: ImageProvenance): boolean {
  return Object.values(editorialImages).some((entry) => {
    const known = editorialRecord(entry);
    return JSON.stringify(known) === JSON.stringify(image);
  });
}
