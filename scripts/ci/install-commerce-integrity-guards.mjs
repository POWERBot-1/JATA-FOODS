// Disposable CI fixture only. Never use this to migrate or configure production.
import { readFile } from "node:fs/promises";
import pg from "pg";
const expected = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
if (process.env.GITHUB_ACTIONS !== "true" || process.env.DATABASE_URL !== expected || process.env.JATA_FOODS_INTEGRATION !== "1") {
  throw new Error("Commerce guards require the exact disposable GitHub Actions database");
}
const client = new pg.Client({ connectionString: expected.replace("?schema=public", "") });
try {
  await client.connect();
  const identity = await client.query("SELECT current_database() AS db, current_user AS role");
  if (identity.rows[0]?.db !== "jata_foods_ci" || identity.rows[0]?.role !== "ci") throw new Error("Unexpected database identity");
  await client.query(await readFile("prisma/review-only/commerce-integrity-guards.sql", "utf8"));
  console.log("Installed review-only commerce guards on disposable CI database");
} finally { await client.end(); }
