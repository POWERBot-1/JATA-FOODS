import { describe, expect, it } from "vitest";
import { collections, editorialPhoto } from "./marketplace-collections";
import type { MarketplaceProductCard } from "./services/marketplace-catalogue";
describe("editorial marketplace collections", () => {
  it("has distinct routes, images and explicit keyword searches", () => {
    expect(new Set(collections.map((c) => c.slug)).size).toBe(collections.length);
    expect(new Set(collections.map((c) => c.image)).size).toBe(collections.length);
    expect(collections.every((c) => c.term.length > 0 && c.image.startsWith("/images/"))).toBe(true);
  });
  it("never invents an image for an unrelated product", () => {
    expect(editorialPhoto({ name: "Synthetic honey" } as MarketplaceProductCard)).toBeNull();
    expect(editorialPhoto({ name: "Synthetic tomato" } as MarketplaceProductCard)?.slug).toBe("fresh-produce");
    expect(editorialPhoto({ name: "Synthetic eggs" } as MarketplaceProductCard)?.slug).toBe("eggs");
  });
});
