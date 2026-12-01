import type { Prisma } from "@/generated/prisma/client";

/**
 * There is currently no trusted payment-provider verification path. A stored
 * PAID/SUCCEEDED status, verifiedAt, provider reference or audit row is not
 * independent payment proof. Keep the production boundary closed until a
 * separately reviewed verifier can validate order, amount, currency, provider
 * authenticity, replay and revocation within the protected transaction.
 *
 * This function has no environment flag, caller-supplied verifier or runtime
 * bypass. Tests of unrelated capacity mechanics may mock the module, and must
 * label that assumption; unmocked tests must verify that writes are refused.
 */
export class PaymentEvidenceUnverifiedError extends Error {
  readonly code = "PAYMENT_EVIDENCE_UNVERIFIED";
  constructor() {
    super("PAYMENT_EVIDENCE_UNVERIFIED: trusted payment verification is unavailable");
    this.name = "PaymentEvidenceUnverifiedError";
  }
}

export async function requireVerifiedPayment(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  // Covered callers await this async contract so a future transaction-bound
  // verifier can reject before any write. The arguments grant no authority.
  void tx;
  void orderId;
  throw new PaymentEvidenceUnverifiedError();
}
