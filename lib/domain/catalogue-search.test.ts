import { describe, expect, it } from "vitest";
import { catalogueSearchTerms } from "./catalogue-search";

describe("bounded catalogue keyword extraction", () => {
  it("extracts and deduplicates product terms from an everyday phrase", () => {
    expect(catalogueSearchTerms("Please show me tomatoes and eggs, tomatoes!")).toEqual(["tomato", "egg"]);
  });
  it("supports Unicode words, strips punctuation and bounds the number of terms", () => {
    expect(catalogueSearchTerms("MAHINDI maziwa!\nbeans mangoes rice eggs flour oil")).toEqual(["mahindi", "maziwa", "bean", "mango", "rice", "egg"]);
  });
  it("does not turn stop-word-only text into an unfiltered search", () => {
    expect(catalogueSearchTerms("please show me the")).toEqual([]);
  });
});
