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
  it("recognizes the real P2010 shape a raw Serializable conflict actually produces", () => {
    // Measured against PostgreSQL 16.16 through the pg adapter: a genuine 40001
    // raised by a raw statement inside a Serializable $transaction arrives as
    // P2010 with the SQLSTATE at meta.driverAdapterError, not at error.cause.
    // The old classifier returned false here, which is why a retryable conflict
    // surfaced as a hard CI failure.
    const measured = new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `40001`.", {
      code: "P2010",
      clientVersion: "test",
      meta: { driverAdapterError: { kind: "TransactionWriteConflict", cause: { originalCode: "40001" } } },
    });
    expect(isDeliveryTransactionConflict(measured)).toBe(true);
    const direct = new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `40P01`.", {
      code: "P2010",
      clientVersion: "test",
      meta: { driverAdapterError: { originalCode: "40P01" } },
    });
    expect(isDeliveryTransactionConflict(direct)).toBe(true);
    // Still narrow: a non-conflict SQLSTATE in the same wrapper is not retried.
    const unique = new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `23505`.", {
      code: "P2010",
      clientVersion: "test",
      meta: { driverAdapterError: { cause: { originalCode: "23505" } } },
    });
    expect(isDeliveryTransactionConflict(unique)).toBe(false);
  });
  it("does not retry unknown, unrelated or ambiguous errors", () => {
    expect(isDeliveryTransactionConflict(adapter("TransactionWriteConflict", "23505"))).toBe(false);
    expect(isDeliveryTransactionConflict(adapter("ForeignKeyConstraintViolation", "40001"))).toBe(false);
    expect(isDeliveryTransactionConflict(new Error("40001"))).toBe(false);
    expect(isDeliveryTransactionConflict({ name: "DriverAdapterError", cause: { kind: "TransactionWriteConflict", originalCode: "40001" } })).toBe(false);
    expect(isDeliveryTransactionConflict(null)).toBe(false);
  });
});
