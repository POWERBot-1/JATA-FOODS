import { afterEach, describe, expect, it } from "vitest";
import { isDeliverySandboxApiEnabled } from "./delivery-sandbox-gate";

describe("delivery sandbox gate", () => {
  afterEach(() => { delete process.env.ENABLE_DELIVERY_SANDBOX_API; delete process.env.JATA_FOODS_ENV; delete process.env.DELIVERY_PROVIDER; });
  it("is disabled by default and never enables in production or with live providers", () => {
    delete process.env.ENABLE_DELIVERY_SANDBOX_API;
    expect(isDeliverySandboxApiEnabled()).toBe(false);
    process.env.ENABLE_DELIVERY_SANDBOX_API = "true";
    process.env.DELIVERY_PROVIDER = "mock";
    process.env.JATA_FOODS_ENV = "production";
    expect(isDeliverySandboxApiEnabled()).toBe(false);
    process.env.JATA_FOODS_ENV = "test";
    process.env.DELIVERY_PROVIDER = "live";
    expect(isDeliverySandboxApiEnabled()).toBe(false);
    process.env.DELIVERY_PROVIDER = "mock";
    expect(isDeliverySandboxApiEnabled()).toBe(true);
    const previous = process.env.NODE_ENV;
    try {
      for (const nodeEnv of ["production", "staging", "", "unknown"]) {
        for (const appEnv of ["development", "test", "staging"]) {
          Object.assign(process.env, { NODE_ENV: nodeEnv, JATA_FOODS_ENV: appEnv });
          expect(isDeliverySandboxApiEnabled()).toBe(false);
        }
      }
      for (const nodeEnv of ["development", "test"]) {
        for (const appEnv of ["development", "test", "staging"]) {
          Object.assign(process.env, { NODE_ENV: nodeEnv, JATA_FOODS_ENV: appEnv });
          expect(isDeliverySandboxApiEnabled()).toBe(true);
        }
      }
    } finally { Object.assign(process.env, { NODE_ENV: previous }); }
  });
});
