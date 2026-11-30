import { Prisma } from "@/generated/prisma/client";

/**
 * Recognize only known, definitely aborted serializable/deadlock transactions.
 *
 * Two real error shapes reach this code, and both must be recognized:
 *
 *   1. `P2034` - Prisma's own write-conflict/deadlock code.
 *   2. `P2010` (raw query failed) carrying the SQLSTATE one level deeper, at
 *      `meta.driverAdapterError` (with `cause.originalCode` or `originalCode`).
 *      Measured against PostgreSQL 16.16: a genuine serialization failure raised
 *      inside a `Serializable` `$transaction` of raw statements arrives as
 *      `P2010` + `meta.driverAdapterError` + `40001`. The previous classifier only
 *      looked at `error.cause`, so it returned false and the operation surfaced a
 *      retryable conflict as a hard failure - the intermittent CI `P2034`/`40001`.
 *
 * The check stays deliberately narrow: only 40001/40P01 count, so a unique
 * violation (23505) or any other adapter error is NOT retried here.
 */
export function isTransactionConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") return true;

  const conflictCodes = new Set(["40001", "40P01"]);
  const sqlStateOf = (value: unknown): string | null => {
    if (!value || typeof value !== "object") return null;
    const record = value as { kind?: unknown; originalCode?: unknown; cause?: unknown };
    const direct = record.originalCode;
    if (typeof direct === "string" && conflictCodes.has(direct)) return direct;
    const nested = (record.cause as { originalCode?: unknown } | undefined)?.originalCode;
    if (typeof nested === "string" && conflictCodes.has(nested)) return nested;
    return null;
  };

  if (!(error instanceof Error)) return false;
  // Shape 2: Prisma known error whose meta carries the adapter error.
  const meta = (error as { meta?: { driverAdapterError?: unknown } }).meta;
  if (meta && typeof meta === "object") {
    const state = sqlStateOf(meta.driverAdapterError);
    if (state) return true;
  }
  // Original shape: a bare DriverAdapterError with the SQLSTATE on its cause.
  if (error.name !== "DriverAdapterError") return false;
  const cause = error.cause as { kind?: unknown } | undefined;
  return cause?.kind === "TransactionWriteConflict" && sqlStateOf(error) !== null;
}
