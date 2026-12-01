import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { ingestVerifiedWhatsAppWebhook } from "./whatsapp-webhook-ingest";

// Only the approved business number is synthetic; the ingestion logic is real.
vi.mock("../integrations/whatsapp/cloud-api", async (original) => ({
  ...await original<typeof import("../integrations/whatsapp/cloud-api")>(),
  JATA_FOODS_WHATSAPP_NUMBER: "+12025550100",
}));

const secret = "synthetic-webhook-secret-at-least-32-bytes";
const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1577507910876637", changes: [{ field: "messages", value: {
  metadata: { phone_number_id: "1410689095470986", display_phone_number: "12025550100" },
  messages: [{ id: "wamid.synthetic", from: "12025550123", timestamp: "1795881700", type: "text", text: { body: "synthetic" } }],
} }] }] }));
const input = { rawBody, signatureHeader: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
  appSecret: secret, businessPhoneE164: "+12025550100", phoneNumberId: "1410689095470986", wabaId: "1577507910876637" };
const uniqueError = () => new Prisma.PrismaClientKnownRequestError("synthetic unique error", { code: "P2002", clientVersion: "test" });

describe("webhook duplicate recognition", () => {
  it("rejects a correctly signed body with invalid UTF-8 without touching the database", async () => {
    const invalid = Buffer.concat([Buffer.from('{"object":"whatsapp_business_account","entry":[],"x":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const signatureHeader = "sha256=" + createHmac("sha256", secret).update(invalid).digest("hex");
    const db = { $transaction: vi.fn() } as unknown as PrismaClient;
    await expect(ingestVerifiedWhatsAppWebhook(db, { ...input, rawBody: invalid, signatureHeader })).rejects.toThrow("INVALID_PAYLOAD");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("acknowledges a unique conflict only after confirming the exact receipt exists", async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: "existing" });
    const db = { $transaction: vi.fn().mockRejectedValue(uniqueError()), whatsAppWebhookReceipt: { findUnique } } as unknown as PrismaClient;
    await expect(ingestVerifiedWhatsAppWebhook(db, input)).resolves.toBe("duplicate");
    expect(findUnique).toHaveBeenCalledWith({ where: { payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/) }, select: { id: true } });
  });

  it("does not acknowledge an unrelated unique failure or a failed receipt lookup", async () => {
    for (const findUnique of [vi.fn().mockResolvedValue(null), vi.fn().mockRejectedValue(new Error("synthetic database failure"))]) {
      const db = { $transaction: vi.fn().mockRejectedValue(uniqueError()), whatsAppWebhookReceipt: { findUnique } } as unknown as PrismaClient;
      await expect(ingestVerifiedWhatsAppWebhook(db, input)).rejects.toThrow("PERSISTENCE_FAILURE");
    }
  });
});
