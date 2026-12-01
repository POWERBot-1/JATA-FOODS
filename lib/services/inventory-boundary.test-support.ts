import { Client } from "pg";

// Synthetic, read-only experiment. Not a production auth, inventory or cart API.
const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const adminUrl = "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test";
const readerUrl = "postgresql://inventory_lab_reader:inventory_lab_ci@127.0.0.1:5434/jata_cart_test";
export class InventoryLabDenied extends Error { constructor() { super("Synthetic inventory request denied"); this.name = "InventoryLabDenied"; } }
function deny(): never { throw new InventoryLabDenied(); }
function gate() {
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" || process.env.JATA_FOODS_INTEGRATION !== "1" ||
      process.env.ENABLE_INVENTORY_BOUNDARY_LAB !== "true" || process.env.DATABASE_URL !== appUrl ||
      process.env.TEST_CART_DATABASE_URL !== adminUrl || process.env.INVENTORY_LAB_DATABASE_URL !== readerUrl) deny();
}
/** Never accepts tenant/buyer IDs or an injected connection. Stock is NOT reserved. */
export async function readInventoryLab(input: { token: string; productId: string }): Promise<{ quantity: number }> {
  gate();
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).sort().join(",") !== "productId,token" ||
      typeof input.token !== "string" || !/^[a-f0-9]{64}$/.test(input.token) ||
      typeof input.productId !== "string" || !/^product_[a-f0-9]{32}$/.test(input.productId)) deny();
  const client = new Client({ connectionString: readerUrl, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const target = await client.query(`SELECT current_database() AS db, current_user AS username, r.rolsuper, r.rolbypassrls
      FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`);
    if (target.rows[0]?.db !== "jata_cart_test" || target.rows[0]?.username !== "inventory_lab_reader" ||
        target.rows[0]?.rolsuper !== false || target.rows[0]?.rolbypassrls !== false) deny();
    await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
    try {
      await client.query("SELECT set_config('inventory_lab.token', $1, true)", [input.token]);
      const scopes = await client.query("SELECT tenant_id,buyer_id FROM inventory_lab.scope()");
      if (scopes.rowCount !== 1) deny();
      const scope = scopes.rows[0];
      const result = await client.query(`SELECT COALESCE(SUM(s.quantity),0)::text AS quantity
        FROM inventory_lab.stock s JOIN inventory_lab.location l USING (tenant_id,buyer_id,location_id)
        WHERE s.tenant_id=$1 AND s.buyer_id=$2 AND s.product_id=$3 AND l.active
          AND (s.expires_at IS NULL OR s.expires_at > clock_timestamp())`, [scope.tenant_id, scope.buyer_id, input.productId]);
      // A missing or expired scope is not treated as a zero-stock response.
      if ((await client.query("SELECT 1 FROM inventory_lab.scope() WHERE tenant_id=$1 AND buyer_id=$2", [scope.tenant_id, scope.buyer_id])).rowCount !== 1) deny();
      const quantity = Number(result.rows[0].quantity);
      if (!Number.isSafeInteger(quantity) || quantity < 0) deny();
      await client.query("COMMIT");
      return { quantity };
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  } finally { await client.end(); }
}
