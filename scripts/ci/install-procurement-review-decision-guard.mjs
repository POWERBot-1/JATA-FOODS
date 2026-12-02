// Disposable GitHub Actions fixture only; never a production migration tool.
import { readFile } from "node:fs/promises";
import pg from "pg";

const expected = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.DATABASE_URL !== expected || process.env.JATA_FOODS_INTEGRATION !== "1") {
  throw new Error("Procurement decision guard fixture requires the exact disposable GitHub Actions database");
}
const client = new pg.Client({ connectionString: expected.replace("?schema=public", "") });
try {
  await client.connect();
  await client.query(await readFile("prisma/migrations/20261202040000_procurement_review_decision_append_only/migration.sql", "utf8"));
  console.log("Installed procurement review decision append-only guard on disposable CI database");
} finally {
  await client.end();
}
