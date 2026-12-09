export const CUSTOMER_STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;

export class CustomerStepUpRequiredError extends Error {
  readonly code = "STEP_UP_REQUIRED" as const;

  constructor() {
    super("Recent customer reauthentication is required");
    this.name = "CustomerStepUpRequiredError";
  }
}

/** The timestamp must come from a server-verified identity-provider auth_time. */
export function isCustomerStepUpFresh(authenticatedAt: Date, now: Date): boolean {
  if (!Number.isFinite(authenticatedAt.getTime()) || !Number.isFinite(now.getTime())) return false;
  const age = now.getTime() - authenticatedAt.getTime();
  return age >= 0 && age <= CUSTOMER_STEP_UP_MAX_AGE_MS;
}
