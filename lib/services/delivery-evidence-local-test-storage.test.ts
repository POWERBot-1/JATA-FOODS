import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalTestDeliveryEvidenceStore } from "./delivery-evidence-local-test-storage";

let root: string;
const names = ["JATA_FOODS_ENV", "DELIVERY_PROVIDER", "ENABLE_DELIVERY_EVIDENCE_SANDBOX"] as const;
const saved = { ...process.env };
const objectName = (tenant: string, key: string) => createHash("sha256").update(JSON.stringify([tenant, key])).digest("hex");

describe("persistent local evidence test adapter", () => {
  beforeEach(async () => {
    Object.assign(process.env, { JATA_FOODS_ENV: "test", DELIVERY_PROVIDER: "mock", ENABLE_DELIVERY_EVIDENCE_SANDBOX: "true" });
    root = await mkdtemp(join(tmpdir(), "jata-evidence-test-"));
  });
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  });
  it("persists synthetic bytes across adapter instances and isolates tenant keys", async () => {
    const first = await LocalTestDeliveryEvidenceStore.open(root);
    await first.put("tenant-a", "object-1", Buffer.from("synthetic"));
    const reopened = await LocalTestDeliveryEvidenceStore.open(root);
    expect(Buffer.from((await reopened.read("tenant-a", "object-1"))!).toString()).toBe("synthetic");
    expect(await reopened.read("tenant-b", "object-1")).toBeNull();
    await expect(reopened.put("tenant-a", "object-1", Buffer.from("duplicate"))).rejects.toThrow();
    await expect(reopened.read("../tenant", "object-1")).rejects.toThrow();
    const path = join(root, objectName("tenant-a", "object-1"));
    expect((await readFile(path)).toString()).toBe("synthetic");
    await chmod(path, 0o644);
    await expect(reopened.read("tenant-a", "object-1")).rejects.toThrow();
  });
  it("rejects symlink objects, nonprivate roots and non-test environments", async () => {
    const store = await LocalTestDeliveryEvidenceStore.open(root);
    await symlink("/dev/null", join(root, objectName("tenant", "link")));
    await expect(store.read("tenant", "link")).rejects.toThrow();
    await expect(store.put("tenant", "link", Buffer.from("x"))).rejects.toThrow();
    await chmod(root, 0o755);
    await expect(LocalTestDeliveryEvidenceStore.open(root)).rejects.toThrow();
    process.env.JATA_FOODS_ENV = "production";
    await expect(store.read("tenant", "link")).rejects.toThrow("test-only");
  });
});
