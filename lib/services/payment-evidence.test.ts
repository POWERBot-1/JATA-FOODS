import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentEvidenceUnverifiedError, requireVerifiedPayment } from "./payment-evidence";

afterEach(() => vi.unstubAllEnvs());

describe("payment evidence fail-closed boundary", () => {
  it("never treats an environment flag, caller context or order identifier as verified payment", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("JATA_FOODS_INTEGRATION", "1");
    vi.stubEnv("ENABLE_DELIVERY_ISOLATED_TESTS", "true");
    const tx = new Proxy({}, { get: () => { throw new Error("No database field is trusted as payment proof"); } });
    for (const orderId of ["order", "", "synthetic-paid-order"]) {
      await expect(requireVerifiedPayment(tx as never, orderId)).rejects.toBeInstanceOf(PaymentEvidenceUnverifiedError);
      await expect(requireVerifiedPayment(tx as never, orderId)).rejects.toMatchObject({ code: "PAYMENT_EVIDENCE_UNVERIFIED" });
    }
  });
});
