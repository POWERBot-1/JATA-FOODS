import { describe, expect, it, vi } from "vitest";
import { CustomerStepUpRequiredError } from "./customer-step-up";
import { requireBuyerStepUp } from "./buyer-authorization-transaction";

const now = new Date("2026-12-02T12:00:00.000Z");

function lockedBuyer(authenticatedAt: Date) {
  return { session: { authenticatedAt } } as never;
}

describe("buyer authorization step-up gate", () => {
  it("accepts only a fresh verified authentication timestamp from the locked session", async () => {
    const tx = { $queryRaw: vi.fn(async () => [{ now }]) };
    await expect(requireBuyerStepUp(tx as never, lockedBuyer(new Date(now.getTime() - 2 * 60 * 1000))))
      .resolves.toEqual(now);
    expect(tx.$queryRaw).toHaveBeenCalledOnce();
  });

  it("rejects stale, future and invalid session authentication timestamps", async () => {
    for (const authenticatedAt of [
      new Date(now.getTime() - 5 * 60 * 1000 - 1),
      new Date(now.getTime() + 1),
      new Date(Number.NaN),
    ]) {
      const tx = { $queryRaw: vi.fn(async () => [{ now }]) };
      await expect(requireBuyerStepUp(tx as never, lockedBuyer(authenticatedAt)))
        .rejects.toBeInstanceOf(CustomerStepUpRequiredError);
    }
  });
});
