const disposableUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
/** Never rewrite an integration client's target: it may already have been constructed. */
export function enableDeliveryTestEnvironment(options?: { mocked: true }) {
  if (options?.mocked) process.env.DATABASE_URL = disposableUrl;
  if (process.env.DATABASE_URL !== disposableUrl || (options?.mocked !== true && process.env.JATA_FOODS_INTEGRATION !== "1")) {
    throw new Error("Exact disposable delivery CI database required");
  }
  Object.assign(process.env, {
    NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1",
    ENABLE_DELIVERY_ISOLATED_TESTS: "true", DELIVERY_PROVIDER: "mock",
  });
}
