import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { DeliveryEvidenceStore } from "./delivery-evidence-storage";

const MAX_BYTES = 262144;
function testOnly() {
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" || process.env.DELIVERY_PROVIDER !== "mock" ||
      process.env.ENABLE_DELIVERY_EVIDENCE_SANDBOX !== "true") throw new Error("Local evidence adapter is test-only");
}
async function assertPrivateRoot(absolute: string) {
  const temp = await realpath(tmpdir());
  const canonical = await realpath(absolute);
  const stat = await lstat(absolute);
  if (!canonical.startsWith(`${temp}${sep}`) || canonical !== absolute || !stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.mode & 0o777) !== 0o700 || (typeof process.getuid === "function" && stat.uid !== process.getuid()) || dirname(absolute) === absolute) {
    throw new Error("A private, owned temporary test directory is required");
  }
}
function objectName(tenantId: string, objectKey: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(tenantId) || !/^[A-Za-z0-9_-]{1,128}$/.test(objectKey)) throw new Error("Invalid object identity");
  return createHash("sha256").update(JSON.stringify([tenantId, objectKey])).digest("hex");
}

/** Synthetic test data only. Not encrypted, WORM, multi-host, or a production provider. */
export class LocalTestDeliveryEvidenceStore implements DeliveryEvidenceStore {
  private constructor(private readonly root: string) {}

  static async open(root: string): Promise<LocalTestDeliveryEvidenceStore> {
    testOnly();
    const absolute = resolve(root);
    await assertPrivateRoot(absolute);
    return new LocalTestDeliveryEvidenceStore(absolute);
  }

  async put(tenantId: string, objectKey: string, bytes: Uint8Array): Promise<void> {
    testOnly();
    await assertPrivateRoot(this.root);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > MAX_BYTES) throw new Error("Invalid object size");
    const file = await open(join(this.root, objectName(tenantId, objectKey)), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(bytes); await file.sync(); }
    finally { await file.close(); }
  }

  async read(tenantId: string, objectKey: string): Promise<Uint8Array | null> {
    testOnly();
    await assertPrivateRoot(this.root);
    let file;
    try { file = await open(join(this.root, objectName(tenantId, objectKey)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_BYTES || (stat.mode & 0o777) !== 0o600 ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Invalid local test object");
      const bytes = await file.readFile();
      if (bytes.length !== stat.size) throw new Error("Local test object changed while reading");
      return bytes;
    } finally { await file.close(); }
  }
}
