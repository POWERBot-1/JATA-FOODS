import { describe, expect, it } from "vitest";
import { CustomerStepUpRequiredError, isCustomerStepUpFresh } from "./customer-step-up";

describe("customer step-up freshness", () => {
  const now = new Date("2026-12-02T12:00:00.000Z");

  it("accepts a provider authentication at the current time and at the inclusive limit", () => {
    expect(isCustomerStepUpFresh(now, now)).toBe(true);
    expect(isCustomerStepUpFresh(new Date(now.getTime() - 5 * 60 * 1000), now)).toBe(true);
  });

  it("rejects stale, future-dated and invalid authentication timestamps", () => {
    expect(isCustomerStepUpFresh(new Date(now.getTime() - 5 * 60 * 1000 - 1), now)).toBe(false);
    expect(isCustomerStepUpFresh(new Date(now.getTime() + 1), now)).toBe(false);
    expect(isCustomerStepUpFresh(new Date(Number.NaN), now)).toBe(false);
    expect(isCustomerStepUpFresh(now, new Date(Number.NaN))).toBe(false);
  });

  it("uses a stable API error code for callers to trigger secure reauthentication", () => {
    const error = new CustomerStepUpRequiredError();
    expect(error.name).toBe("CustomerStepUpRequiredError");
    expect(error.code).toBe("STEP_UP_REQUIRED");
  });
});
