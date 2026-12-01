import { Client } from "pg";
const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const fixtureUrl = "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test";
const runtimeUrl = "postgresql://buyer_identity_lab_runtime:buyer_identity_ci@127.0.0.1:5434/jata_cart_test";
export class BuyerIdentityLabDenied extends Error { constructor() { super("Synthetic identity probe denied"); this.name = "BuyerIdentityLabDenied"; } }
function deny(): never { throw new BuyerIdentityLabDenied(); }
/** Fixture-only probe; no caller-supplied principal, buyer, tenant or DB client. */
export async function probeBuyerIdentityLab(input: { token: string; key: string; expectedVersion: number }): Promise<void> {
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" || process.env.JATA_FOODS_INTEGRATION !== "1" ||
      process.env.ENABLE_BUYER_IDENTITY_LAB !== "true" || process.env.DATABASE_URL !== appUrl ||
      process.env.TEST_CART_DATABASE_URL !== fixtureUrl || process.env.BUYER_IDENTITY_LAB_DATABASE_URL !== runtimeUrl) deny();
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).sort().join(",") !== "expectedVersion,key,token" ||
      typeof input.token !== "string" || !/^[a-f0-9]{64}$/.test(input.token) || typeof input.key !== "string" || !/^[a-f0-9]{32}$/.test(input.key) ||
      !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion > 2147483647) deny();
  const client = new Client({ connectionString: runtimeUrl, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const target = await client.query(`SELECT current_database() AS db,current_user AS username,r.rolsuper,r.rolbypassrls
      FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`);
    if (target.rows[0]?.db !== "jata_cart_test" || target.rows[0]?.username !== "buyer_identity_lab_runtime" ||
        target.rows[0]?.rolsuper !== false || target.rows[0]?.rolbypassrls !== false) deny();
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('buyer_identity_lab.token',$1,true)", [input.token]);
      await client.query("SELECT buyer_identity_lab.record_probe($1,$2)", [input.key, input.expectedVersion]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      if (error && typeof error === "object" && "code" in error && error.code === "P4031") deny();
      throw error;
    }
  } finally { await client.end(); }
}
