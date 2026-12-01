import { describe, expect, it } from "vitest";
import { MockDeliveryEvidenceStore } from "./delivery-evidence-storage";

describe("mock delivery evidence storage", () => {
  it("isolates tenant keys and copies bytes at both boundaries", async () => {
    const store = new MockDeliveryEvidenceStore();
    const input = new Uint8Array([1, 2, 3]);
    await store.put("tenant-a", "object", input);
    input[0] = 9;
    expect(await store.read("tenant-b", "object")).toBeNull();
    const result = await store.read("tenant-a", "object");
    expect(result).toEqual(new Uint8Array([1, 2, 3]));
    if (result) result[0] = 7;
    expect(await store.read("tenant-a", "object")).toEqual(new Uint8Array([1, 2, 3]));
    await expect(store.put("tenant-a", "object", input)).rejects.toThrow();
  });
});
