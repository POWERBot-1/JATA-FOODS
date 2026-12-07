import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertBuyerAuthorizationFresh, lockBuyerAuthorization, requireBuyerStepUp } from "./buyer-authorization-transaction";

export class BuyerQuoteWithdrawalUnavailableError extends Error {
  constructor() { super("This quote request can no longer be withdrawn"); this.name = "BuyerQuoteWithdrawalUnavailableError"; }
}
export class BuyerQuoteWithdrawalInputError extends Error {
  constructor(message: string) { super(message); this.name = "BuyerQuoteWithdrawalInputError"; }
}

export function validateBuyerQuoteRequestNumber(value: unknown): string {
  if (typeof value !== "string" || !/^JQR-[A-Z0-9]{16}$/.test(value)) {
    throw new BuyerQuoteWithdrawalInputError("A valid quote request number is required");
  }
  return value;
}

export function canWithdrawBuyerQuoteRequest(status: string): boolean {
  return status === "SUBMITTED" || status === "UNDER_REVIEW";
}

export async function withdrawBuyerQuoteRequest(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
  requestNumber: string,
) {
  if (!tenantId || tenantId.length > 128) throw new BuyerQuoteWithdrawalInputError("A valid tenantId is required");
  validateBuyerQuoteRequestNumber(requestNumber);

  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "QUOTE_REQUEST");
    const [request] = await tx.$queryRaw<Array<{ id: string; requestNumber: string; status: string }>>`
      SELECT id, "requestNumber", status::text AS status
      FROM "BuyerQuoteRequest"
      WHERE "requestNumber" = ${requestNumber}
        AND "tenantId" = ${authorization.tenant.id}
        AND "buyerId" = ${authorization.tenant.buyerId}
        AND "principalId" = ${authorization.principal.id}
        AND "membershipId" = ${authorization.membership.id}
      FOR UPDATE`;
    if (!request) throw new BuyerQuoteWithdrawalUnavailableError();
    if (request.status === "WITHDRAWN") {
      await assertBuyerAuthorizationFresh(tx, authorization);
      return { requestNumber: request.requestNumber, status: "WITHDRAWN", replayed: true };
    }
    if (!canWithdrawBuyerQuoteRequest(request.status)) throw new BuyerQuoteWithdrawalUnavailableError();
    await requireBuyerStepUp(tx, authorization);

    await tx.buyerQuoteRequest.update({
      where: { id: request.id },
      data: { status: "WITHDRAWN" },
      select: { id: true },
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    await requireBuyerStepUp(tx, authorization);
    return { requestNumber: request.requestNumber, status: "WITHDRAWN", replayed: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
