import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { submitSupplierApplication } from "./submit-supplier-application";
import { createSupplierReferralLink } from "./create-supplier-referral-link";

const now = new Date("2026-11-28T12:00:00Z");
function adapter(code: string) { const error = new Error("synthetic", { cause: { kind: "TransactionWriteConflict", originalCode: code } }); error.name = "DriverAdapterError"; return error; }
const calls = [
  (db: PrismaClient) => submitSupplierApplication(db, { legalName: "Synthetic", supplierType: "TEST", productCategories: ["TEST"], phoneE164: "+19995550123", county: "Test", locality: "Test", acquisitionSource: "WEBSITE", idempotencyKey: "synthetic-retry-key", now }),
  (db: PrismaClient) => createSupplierReferralLink(db, { label: "Synthetic", actorStaffUserId: "staff", staffSessionId: "session", mfaVerifiedAt: now, now }),
];
describe("supplier transaction retry boundaries", () => {
  it.each(calls)("retries a definitely aborted adapter serialization failure", async (call) => {
    const stop = new Error("stop after retry");
    const transaction = vi.fn().mockRejectedValueOnce(adapter("40001")).mockRejectedValueOnce(stop);
    const db = { $transaction: transaction } as unknown as PrismaClient;
    await expect(call(db)).rejects.toBe(stop);
    expect(transaction).toHaveBeenCalledTimes(2);
  });
  it.each(calls)("does not retry ambiguous errors and bounds repeated conflicts", async (call) => {
    const unknown = adapter("08006"), transaction = vi.fn().mockRejectedValue(unknown);
    const db = { $transaction: transaction } as unknown as PrismaClient;
    await expect(call(db)).rejects.toBe(unknown);
    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockReset().mockRejectedValue(adapter("40P01"));
    await expect(call(db)).rejects.toThrow("synthetic");
    expect(transaction).toHaveBeenCalledTimes(3);
  });
});
