/**
 * Temporary containment, not production authorization or proof of isolation.
 * Never enable against real data. A malicious operator/proxy or injected client
 * can still defeat environment and URL checks; see DELIVERY_SECURITY_CONTAINMENT.md.
 */
export function isIsolatedDeliveryTest(): boolean {
  return process.env.NODE_ENV === "test" && process.env.JATA_FOODS_ENV === "test" &&
    process.env.JATA_FOODS_INTEGRATION === "1" && process.env.ENABLE_DELIVERY_ISOLATED_TESTS === "true" &&
    process.env.DELIVERY_PROVIDER === "mock" &&
    process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
}
