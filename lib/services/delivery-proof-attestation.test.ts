import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyDeliveryProofAttestation } from "./delivery-proof-attestation";
const key = "synthetic_sandbox_proof_key_12345678901234567890";
const now = new Date("2026-11-28T12:00:00Z");
function sign(data: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}
const claims = () => ({ version: 1, deliveryId: "delivery-1", assignmentId: "assignment-1", buyerId: "buyer-1", nonce: randomBytes(24).toString("base64url"), evidenceDigest: "a".repeat(64), expiresAt: now.getTime() + 60000 });

describe("sandbox delivery proof attestation", () => {
  const saved = { ...process.env };
  beforeEach(() => Object.assign(process.env, { ENABLE_DELIVERY_PROOF_SANDBOX: "true", DELIVERY_PROVIDER: "mock", JATA_FOODS_ENV: "test", DELIVERY_PROOF_SANDBOX_KEY: key }));
  afterEach(() => {
    for (const name of ["ENABLE_DELIVERY_PROOF_SANDBOX", "DELIVERY_PROVIDER", "JATA_FOODS_ENV", "DELIVERY_PROOF_SANDBOX_KEY"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  });
  it("accepts a bounded, signed mock envelope only", () => {
    const value = claims();
    expect(verifyDeliveryProofAttestation(sign(value), now)).toMatchObject({ deliveryId: value.deliveryId, buyerId: value.buyerId });
    expect(verifyDeliveryProofAttestation("fake-ref-123", now)).toBeNull();
    const token = sign(value);
    const [payload, mac] = token.split(".");
    expect(verifyDeliveryProofAttestation(`${payload}.${(mac[0] === "A" ? "B" : "A") + mac.slice(1)}`, now)).toBeNull();
    expect(verifyDeliveryProofAttestation(sign({ ...value, expiresAt: now.getTime() }), now)).toBeNull();
    expect(verifyDeliveryProofAttestation(sign({ ...value, expiresAt: now.getTime() + 16 * 60000 }), now)).toBeNull();
    expect(verifyDeliveryProofAttestation(sign({ ...value, evidenceDigest: "bad" }), now)).toBeNull();
  });
  it("fails closed unless the mock-only feature and secret are configured", () => {
    const token = sign(claims());
    const previous = process.env.NODE_ENV;
    try {
      for (const nodeEnv of ["production", "staging", "", "unknown"]) {
        for (const appEnv of ["development", "test", "staging"]) {
          Object.assign(process.env, { NODE_ENV: nodeEnv, JATA_FOODS_ENV: appEnv });
          expect(verifyDeliveryProofAttestation(token, now)).toBeNull();
        }
      }
      for (const nodeEnv of ["development", "test"]) {
        for (const appEnv of ["development", "test", "staging"]) {
          Object.assign(process.env, { NODE_ENV: nodeEnv, JATA_FOODS_ENV: appEnv });
          expect(verifyDeliveryProofAttestation(token, now)).not.toBeNull();
        }
      }
    } finally { Object.assign(process.env, { NODE_ENV: previous }); }
    process.env.JATA_FOODS_ENV = "production";
    expect(verifyDeliveryProofAttestation(token, now)).toBeNull();
    process.env.JATA_FOODS_ENV = "test"; process.env.DELIVERY_PROVIDER = "live";
    expect(verifyDeliveryProofAttestation(token, now)).toBeNull();
    process.env.DELIVERY_PROVIDER = "mock"; process.env.ENABLE_DELIVERY_PROOF_SANDBOX = "false";
    expect(verifyDeliveryProofAttestation(token, now)).toBeNull();
  });
});
