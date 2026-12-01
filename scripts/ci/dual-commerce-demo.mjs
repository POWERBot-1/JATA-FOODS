// Synthetic demonstration only. This script never contacts Meta or a payment provider.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const expected = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" ||
    process.env.JATA_FOODS_INTEGRATION !== "1" || process.env.ENABLE_DUAL_COMMERCE_DEMO !== "true" ||
    process.env.DATABASE_URL !== expected) {
  console.error("Synthetic demo refused: explicitly configure the exact disposable CI fixture and test-only gates. See docs/DUAL_COMMERCE_DEMO.md.");
  process.exit(1);
}
const vitest = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url));
const result = spawnSync(process.execPath, [vitest, "run", "lib/services/dual-commerce-demo.integration.test.ts",
  "-t", "demonstrates website and WhatsApp test orders", "--reporter=verbose", "--no-color"], { stdio: "inherit", env: process.env });
if (result.error) { console.error("Synthetic demo could not start."); process.exit(1); }
process.exit(result.status ?? 1);
