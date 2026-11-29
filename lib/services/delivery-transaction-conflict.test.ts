import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { isDeliveryTransactionConflict } from "./delivery-transaction-conflict";

describe("delivery transaction conflict classification", () => {
  function adapter(kind: string, originalCode: string) {
    const error = new Error("synthetic", { cause: { kind, originalCode } });
    error.name = "DriverAdapterError";
    return error;
  }
  it("recognizes Prisma conflicts and PostgreSQL adapter serialization/deadlock failures", () => {
    expect(isDeliveryTransactionConflict(new Prisma.PrismaClientKnownRequestError("test", { code: "P2034", clientVersion: "test" }))).toBe(true);
    expect(isDeliveryTransactionConflict(adapter("TransactionWriteConflict", "40001"))).toBe(true);
    expect(isDeliveryTransactionConflict(adapter("TransactionWriteConflict", "40P01"))).toBe(true);
  });
  it("does not retry unknown, unrelated or ambiguous errors", () => {
    expect(isDeliveryTransactionConflict(adapter("TransactionWriteConflict", "23505"))).toBe(false);
    expect(isDeliveryTransactionConflict(adapter("ForeignKeyConstraintViolation", "40001"))).toBe(false);
    expect(isDeliveryTransactionConflict(new Error("40001"))).toBe(false);
    expect(isDeliveryTransactionConflict({ name: "DriverAdapterError", cause: { kind: "TransactionWriteConflict", originalCode: "40001" } })).toBe(false);
    expect(isDeliveryTransactionConflict(null)).toBe(false);
  });
});
