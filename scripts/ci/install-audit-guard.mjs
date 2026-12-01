// This is a disposable GitHub Actions fixture, not a production migration tool.
import { readFile } from "node:fs/promises";
import pg from "pg";

const expected = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.DATABASE_URL !== expected || process.env.JATA_FOODS_INTEGRATION !== "1") {
  throw new Error("Audit guard fixture requires the exact disposable GitHub Actions database");
}
const client = new pg.Client({ connectionString: expected.replace("?schema=public", "") });
try {
  await client.connect();
  await client.query(await readFile("prisma/review-only/audit-append-only.sql", "utf8"));
  console.log("Installed review-only audit guard on disposable CI database");
} finally {
  await client.end();
}
