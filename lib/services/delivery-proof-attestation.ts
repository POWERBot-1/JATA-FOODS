import { createHmac, timingSafeEqual, createHash } from "node:crypto";

/**
 * Mock-only signed attestation envelope. A valid MAC proves only that the holder
 * of the sandbox key signed the payload; it does not verify physical delivery,
 * an image, a recipient's identity or an independently trusted provider.
 * No production issuer exists. Fail closed outside an explicitly enabled mock environment.
 */
export interface DeliveryProofClaims {
  deliveryId: string;
  assignmentId: string;
  buyerId: string;
  nonce: string;
  evidenceDigest: string;
  expiresAt: number;
}

export function verifyDeliveryProofAttestation(token: string, now: Date): (DeliveryProofClaims & { tokenDigest: string }) | null {
  const key = process.env.DELIVERY_PROOF_SANDBOX_KEY ?? "";
  if (!["development", "test"].includes(process.env.NODE_ENV ?? "") || process.env.ENABLE_DELIVERY_PROOF_SANDBOX !== "true" || process.env.DELIVERY_PROVIDER !== "mock" ||
      !["development", "test", "staging"].includes(process.env.JATA_FOODS_ENV ?? "") ||
      Buffer.byteLength(key, "utf8") < 32 || key.startsWith("REPLACE_") || !Number.isFinite(now.getTime()) ||
      typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]{1,1500}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return null;
  const supplied = Buffer.from(parts[1], "base64url");
  const expected = createHmac("sha256", key).update(parts[0]).digest();
  if (supplied.length !== expected.length || supplied.toString("base64url") !== parts[1] || !timingSafeEqual(supplied, expected)) return null;
  let data: unknown;
  try { data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { return null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const claims = data as Record<string, unknown>;
  if (claims.version !== 1 || typeof claims.deliveryId !== "string" || !claims.deliveryId || claims.deliveryId.length > 128 ||
      typeof claims.assignmentId !== "string" || !claims.assignmentId || claims.assignmentId.length > 128 ||
      typeof claims.buyerId !== "string" || !claims.buyerId || claims.buyerId.length > 128 ||
      typeof claims.nonce !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(claims.nonce) ||
      typeof claims.evidenceDigest !== "string" || !/^[a-f0-9]{64}$/.test(claims.evidenceDigest) ||
      typeof claims.expiresAt !== "number" || !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now.getTime() ||
      claims.expiresAt > now.getTime() + 15 * 60 * 1000) return null;
  return { deliveryId: claims.deliveryId, assignmentId: claims.assignmentId, buyerId: claims.buyerId,
    nonce: claims.nonce, evidenceDigest: claims.evidenceDigest, expiresAt: claims.expiresAt,
    tokenDigest: createHash("sha256").update(token).digest("hex") };
}
