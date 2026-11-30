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
    rules: { "no-restricted-imports": ["error", { patterns: ["**/collection-data-node", "**/collection-data-node.*", "**/collection-db-node", "**/collection-db-node.*", "**/scripts/labs/exclusive-postgres", "**/scripts/labs/exclusive-postgres.*", "**/scripts/labs/prisma-owned-boundary", "**/scripts/labs/prisma-owned-boundary.*", "**/scripts/labs/durable-ledger-child", "**/scripts/labs/durable-ledger-child.*", "**/scripts/labs/db-fence-child", "**/scripts/labs/db-fence-child.*", "**/scripts/labs/db-fence-read-guard", "**/scripts/labs/db-fence-read-guard.*", "**/scripts/labs/db-cancel-ledger", "**/scripts/labs/db-cancel-ledger.*"] }] },
  },
  // The pages router strips getServerSideProps-only imports; app-router code uses the server-only wrapper.
  {
    files: ["pages/collections/*.tsx", "lib/collection-data.ts", "lib/collection-data-node.ts", "lib/collection-db-timeout.integration.test.ts", "lib/collection-termination.integration.test.ts", "lib/collection-late-termination.integration.test.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: ["**/scripts/labs/exclusive-postgres", "**/scripts/labs/exclusive-postgres.*", "**/scripts/labs/prisma-owned-boundary", "**/scripts/labs/prisma-owned-boundary.*", "**/scripts/labs/durable-ledger-child", "**/scripts/labs/durable-ledger-child.*", "**/scripts/labs/db-fence-child", "**/scripts/labs/db-fence-child.*", "**/scripts/labs/db-fence-read-guard", "**/scripts/labs/db-fence-read-guard.*", "**/scripts/labs/db-cancel-ledger", "**/scripts/labs/db-cancel-ledger.*"] }] },
  },
  {
    files: ["lib/exclusive-postgres-lab.integration.test.ts", "lib/prisma-owned-boundary.integration.test.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: ["**/collection-data-node", "**/collection-data-node.*", "**/collection-db-node", "**/collection-db-node.*", "**/scripts/labs/durable-ledger-child", "**/scripts/labs/durable-ledger-child.*", "**/scripts/labs/db-fence-child", "**/scripts/labs/db-fence-child.*", "**/scripts/labs/db-fence-read-guard", "**/scripts/labs/db-fence-read-guard.*", "**/scripts/labs/db-cancel-ledger", "**/scripts/labs/db-cancel-ledger.*"] }] },
  },
];
