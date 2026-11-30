import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({
  baseDirectory: dirname(fileURLToPath(import.meta.url)),
});

export default [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    ignores: [".next/**", "node_modules/**", "coverage/**", "generated/**"],
  },
  {
    files: ["**/*.{ts,tsx,js,mjs}"],
    rules: { "no-restricted-imports": ["error", { patterns: ["**/collection-data-node", "**/collection-data-node.*", "**/collection-db-node", "**/collection-db-node.*", "**/scripts/labs/exclusive-postgres", "**/scripts/labs/exclusive-postgres.*", "**/scripts/labs/prisma-owned-boundary", "**/scripts/labs/prisma-owned-boundary.*", "**/scripts/labs/durable-ledger-child", "**/scripts/labs/durable-ledger-child.*", "**/scripts/labs/db-fence-child", "**/scripts/labs/db-fence-child.*", "**/scripts/labs/db-fence-read-guard", "**/scripts/labs/db-fence-read-guard.*", "**/scripts/labs/db-cancel-ledger", "**/scripts/labs/db-cancel-ledger.*", "**/scripts/labs/db-exec-tenant", "**/scripts/labs/db-exec-tenant.*", "**/scripts/labs/collection-executor-child", "**/scripts/labs/collection-executor-child.*"] }] },
  },
  // The pages router strips getServerSideProps-only imports; app-router code uses the server-only wrapper.
  {
    files: ["pages/collections/*.tsx", "lib/collection-data.ts", "lib/collection-data-node.ts", "lib/collection-db-timeout.integration.test.ts", "lib/collection-termination.integration.test.ts", "lib/collection-late-termination.integration.test.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: ["**/scripts/labs/exclusive-postgres", "**/scripts/labs/exclusive-postgres.*", "**/scripts/labs/prisma-owned-boundary", "**/scripts/labs/prisma-owned-boundary.*", "**/scripts/labs/durable-ledger-child", "**/scripts/labs/durable-ledger-child.*", "**/scripts/labs/db-fence-child", "**/scripts/labs/db-fence-child.*", "**/scripts/labs/db-fence-read-guard", "**/scripts/labs/db-fence-read-guard.*", "**/scripts/labs/db-cancel-ledger", "**/scripts/labs/db-cancel-ledger.*", "**/scripts/labs/db-exec-tenant", "**/scripts/labs/db-exec-tenant.*", "**/scripts/labs/collection-executor-child", "**/scripts/labs/collection-executor-child.*"] }] },
  },
  // The collection executor is a disposable-lab architecture. Application code
  // must not import it; its own integration test is the only permitted importer.
  {
    files: ["app/**/*.{ts,tsx}", "pages/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"],
    ignores: [
      "lib/collection-executor.integration.test.ts",
      "lib/collection-generation-fence.integration.test.ts",
      // Phase 26 capacity suite: exercises the executor's per-backend retirement and
      // capacity accounting directly, and nothing else.
      "lib/collection-capacity-retirement.integration.test.ts",
    ],
    rules: { "no-restricted-imports": ["error", { patterns: ["**/collection-executor-node", "**/collection-executor-node.*"] }] },
  },
  {
    files: ["lib/exclusive-postgres-lab.integration.test.ts", "lib/prisma-owned-boundary.integration.test.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: ["**/collection-data-node", "**/collection-data-node.*", "**/collection-db-node", "**/collection-db-node.*", "**/scripts/labs/durable-ledger-child", "**/scripts/labs/durable-ledger-child.*", "**/scripts/labs/db-fence-child", "**/scripts/labs/db-fence-child.*", "**/scripts/labs/db-fence-read-guard", "**/scripts/labs/db-fence-read-guard.*", "**/scripts/labs/db-cancel-ledger", "**/scripts/labs/db-cancel-ledger.*", "**/scripts/labs/db-exec-tenant", "**/scripts/labs/db-exec-tenant.*", "**/scripts/labs/collection-executor-child", "**/scripts/labs/collection-executor-child.*"] }] },
  },
];
