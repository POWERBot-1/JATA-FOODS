import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { editorialImages, editorialRecord, isPublishableEditorial } from "./image-provenance";

describe("editorial image provenance", () => {
  it("records accurate local dimensions, credits and licence without product or supplier claims", async () => {
    for (const image of Object.values(editorialImages)) {
      const record = editorialRecord(image);
      const metadata = await sharp(await readFile(`public${record.src}`)).metadata();
      expect([metadata.width, metadata.height]).toEqual([record.dimensions.width, record.dimensions.height]);
      expect(record.source.page).toMatch(/^https:\/\/(www\.pexels\.com\/photo|unsplash\.com\/photos)\//);
      expect(record.permission.evidence).toMatch(/^https:\/\/(www\.pexels\.com\/license\/|unsplash\.com\/license)$/);
      expect(record.supplierId).toBeNull();
      expect(record.productId).toBeNull();
      expect(record.verification).toBe("not-product-verified");
      expect(isPublishableEditorial(record)).toBe(true);
    }
  });
  it("fails closed for submitted, purportedly verified, or altered records", () => {
    const image = editorialRecord(editorialImages.tomatoes);
    expect(isPublishableEditorial({ ...image, kind: "supplier-submitted", supplierId: "untrusted", review: "approved" })).toBe(false);
    expect(isPublishableEditorial({ ...image, kind: "independently-verified-product", verification: "independently-verified", productId: "untrusted" })).toBe(false);
    expect(isPublishableEditorial({ ...image, permission: { basis: "unknown", evidence: null } })).toBe(false);
  });
});
