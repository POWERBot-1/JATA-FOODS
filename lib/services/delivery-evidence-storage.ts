// Adapter contract: production implementations must separately prove durable,
// versioned retention, tenant-scoped authorization, integrity checks, safe
// deletion, encryption, availability and recovery. This interface grants none
// of those properties. Callers must authorize access before invoking it.
export interface DeliveryEvidenceStore {
  put(tenantId: string, objectKey: string, bytes: Uint8Array): Promise<void>;
  read(tenantId: string, objectKey: string): Promise<Uint8Array | null>;
}

// Sandbox-only object store. No network, credentials, disk persistence or public URL.
// This is not secure production storage. Objects disappear when the process ends.
export class MockDeliveryEvidenceStore implements DeliveryEvidenceStore {
  readonly #objects = new Map<string, Uint8Array>();

  async put(tenantId: string, objectKey: string, bytes: Uint8Array): Promise<void> {
    const key = `${tenantId}:${objectKey}`;
    if (this.#objects.has(key)) throw new Error("Object already exists");
    this.#objects.set(key, Uint8Array.from(bytes));
  }

  async read(tenantId: string, objectKey: string): Promise<Uint8Array | null> {
    const value = this.#objects.get(`${tenantId}:${objectKey}`);
    return value ? Uint8Array.from(value) : null;
  }
}
