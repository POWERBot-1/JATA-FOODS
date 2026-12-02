import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { submitBuyerCartOrder, submitBuyerCartOrderForLockedScope, BuyerOrderSubmissionError } from "./customer-buyer-order-submission";

describe("order submission input validation (no database)", () => {
  it("rejects malformed website request keys and tenants before any transaction", async () => {
    const db = { $transaction: vi.fn() } as unknown as PrismaClient;
    for (const requestKey of ["", "short", "has space has space", "x".repeat(129)]) {
      await expect(submitBuyerCartOrder(db, "tok", { tenantId: "t", requestKey, siteNumber: null, confirmationCode: "ABCDEF12" })).rejects.toBeInstanceOf(BuyerOrderSubmissionError);
    }
    await expect(submitBuyerCartOrder(db, "tok", { tenantId: "", requestKey: "a".repeat(20), siteNumber: null, confirmationCode: "ABCDEF12" })).rejects.toBeInstanceOf(BuyerOrderSubmissionError);
    expect((db.$transaction as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("rejects malformed confirmation codes and keys before touching the database", async () => {
    const tx = { idempotencyRecord: { findUnique: vi.fn() } } as never;
    const scope = { tenantId: "t", buyerId: "b", principalId: "p", membershipId: "m", now: new Date() };
    await expect(submitBuyerCartOrderForLockedScope(tx, scope, { channel: "WHATSAPP", requestKey: "wamid.12345678", siteNumber: 1, confirmationCode: "zzzzzzzz" }))
      .rejects.toMatchObject({ code: "CONFIRMATION_MISMATCH" });
    await expect(submitBuyerCartOrderForLockedScope(tx, scope, { channel: "WHATSAPP", requestKey: "x", siteNumber: 1, confirmationCode: "ABCDEF12" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
