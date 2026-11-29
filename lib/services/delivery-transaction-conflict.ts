import { Prisma } from "@/generated/prisma/client";

/** Recognize only documented, definitely aborted serializable/deadlock transactions. */
export function isDeliveryTransactionConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") return true;
  if (!(error instanceof Error) || error.name !== "DriverAdapterError" || !error.cause || typeof error.cause !== "object") return false;
  const cause = error.cause as { kind?: unknown; originalCode?: unknown };
  return cause.kind === "TransactionWriteConflict" && (cause.originalCode === "40001" || cause.originalCode === "40P01");
}
