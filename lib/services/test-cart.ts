import { createHash } from "node:crypto";
import { Client } from "pg";

const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const cartUrl = "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test";
export function testCartEnabled() {
  return process.env.NODE_ENV === "test" && process.env.JATA_FOODS_ENV === "test" && process.env.JATA_FOODS_INTEGRATION === "1" &&
    process.env.ENABLE_DISPOSABLE_TEST_CART === "true" && process.env.DATABASE_URL === appUrl && process.env.TEST_CART_DATABASE_URL === cartUrl;
}
export class TestCartRejected extends Error { constructor() { super("Test cart request rejected"); this.name = "TestCartRejected"; } }
const reject = (): never => { throw new TestCartRejected(); };
const fixtureId = (v: unknown, kind: string): v is string => typeof v === "string" && new RegExp(`^${kind}_[a-f0-9]{32}$`).test(v);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
type Context = { token: string; cartId: string };
type SetRequest = { action: "SET"; productId: string; quantity: number; expectedVersion: number; key: string };
type CheckRequest = { action: "CHECK"; expectedVersion: number; key: string };
export type TestCartRequest = SetRequest | CheckRequest;
type Product = { product_id: string; name: string; unit: string; image_kind: "tomato" | "none"; active: boolean; price_minor: number; minimum_qty: number; price_current: boolean; stock: string };
type CartItem = { productId: string; name: string; unit: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number; issue: string | null; imageKind: "tomato" | "none" };
export type TestCartView = { cartId: string; version: number; items: CartItem[]; products: Array<{ id: string; name: string; unit: string; minimumQty: number; priceMinor: number; available: boolean; imageKind: "tomato" | "none" }>; subtotalMinor: number; ready: boolean; replayed: boolean };

function validateContext(c: Context) {
  if (!testCartEnabled() || !c || Object.keys(c).sort().join(",") !== "cartId,token" ||
      typeof c.token !== "string" || !/^[a-f0-9]{64}$/.test(c.token) || !fixtureId(c.cartId, "cart")) reject();
}
function validateRequest(r: TestCartRequest) {
  if (!r || typeof r !== "object" || Array.isArray(r) || !["SET", "CHECK"].includes(r.action) ||
      Object.keys(r).sort().join(",") !== (r.action === "SET" ? "action,expectedVersion,key,productId,quantity" : "action,expectedVersion,key") ||
      !Number.isSafeInteger(r.expectedVersion) || r.expectedVersion < 0 || typeof r.key !== "string" || !/^[a-f0-9]{32}$/.test(r.key) ||
      (r.action === "SET" && (!fixtureId(r.productId, "product") || !Number.isInteger(r.quantity) || r.quantity < 0 || r.quantity > 1000))) reject();
}

async function transact<T>(context: Context, fn: (client: Client, principal: { tenant: string; buyer: string; actor: string; version: number }) => Promise<T>) {
  validateContext(context);
  for (let attempt = 0; attempt < 3; attempt++) {
    const client = new Client({ connectionString: cartUrl, connectionTimeoutMillis: 3000 });
    try {
      await client.connect();
      const target = await client.query("SELECT current_database() AS db, current_user AS username");
      if (target.rows[0]?.db !== "jata_cart_test" || target.rows[0]?.username !== "cart_ci") reject();
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      try {
        const auth = await client.query(`SELECT s.tenant_id, s.buyer_id, s.principal_id FROM test_cart.session s
          JOIN test_cart.grant g USING (tenant_id,buyer_id,principal_id)
          WHERE s.token_hash=$1 AND NOT s.revoked AND s.expires_at > clock_timestamp() AND g.active FOR SHARE OF s,g`, [digest(context.token)]);
        if (auth.rowCount !== 1) reject();
        const a = auth.rows[0];
        const cart = await client.query("SELECT version FROM test_cart.cart WHERE tenant_id=$1 AND buyer_id=$2 AND cart_id=$3 FOR UPDATE", [a.tenant_id, a.buyer_id, context.cartId]);
        if (cart.rowCount !== 1) reject();
        const result = await fn(client, { tenant: a.tenant_id, buyer: a.buyer_id, actor: a.principal_id, version: cart.rows[0].version });
        await client.query("COMMIT");
        return result;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    } catch (error) {
      // pg SQLSTATE 40001 and 40P01 indicate a definitely aborted transaction, not an unknown commit result.
      if (error && typeof error === "object" && "code" in error && ["40001", "40P01"].includes(String(error.code)) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1))); continue;
      }
      throw error;
    } finally { await client.end(); }
  }
  return reject();
}

async function view(client: Client, principal: { tenant: string; buyer: string; version: number }, cartId: string, replayed: boolean): Promise<TestCartView> {
  const args = [principal.tenant, principal.buyer];
  const rows = await client.query(`SELECT p.product_id,p.name,p.unit,p.image_kind,p.active,p.price_minor,p.minimum_qty,
      (p.price_from <= clock_timestamp() AND (p.price_until IS NULL OR p.price_until > clock_timestamp())) AS price_current,
      COALESCE((SELECT SUM(s.quantity) FROM test_cart.stock s JOIN test_cart.location l USING (tenant_id,buyer_id,location_id)
        WHERE s.tenant_id=p.tenant_id AND s.buyer_id=p.buyer_id AND s.product_id=p.product_id AND l.active AND (s.expires_at IS NULL OR s.expires_at > clock_timestamp())),0)::text AS stock
      FROM test_cart.product p WHERE p.tenant_id=$1 AND p.buyer_id=$2 ORDER BY p.product_id`, args);
  const products: Product[] = rows.rows;
  const stored = await client.query("SELECT product_id,quantity,price_snapshot_minor FROM test_cart.item WHERE tenant_id=$1 AND buyer_id=$2 AND cart_id=$3 ORDER BY product_id", [...args, cartId]);
  if (stored.rowCount === null || stored.rowCount > 20 || products.length > 100) reject();
  const items = stored.rows.map((i): CartItem => {
    const p = products.find((row) => row.product_id === i.product_id);
    if (!p) return reject();
    const issue = !p.active || !p.price_current || Number(p.stock) < i.quantity || i.quantity < p.minimum_qty ? "Unavailable or below minimum" :
      p.price_minor !== i.price_snapshot_minor ? "Price changed; review this item" : null;
    return { productId: p.product_id, name: p.name, unit: p.unit, quantity: i.quantity, unitPriceMinor: p.price_minor,
      lineTotalMinor: p.price_minor * i.quantity, issue, imageKind: p.image_kind };
  });
  const subtotalMinor = items.reduce((sum, i) => sum + i.lineTotalMinor, 0);
  if (!Number.isSafeInteger(subtotalMinor)) reject();
  return { cartId, version: principal.version, items, subtotalMinor, ready: items.length > 0 && items.every((i) => i.issue === null), replayed,
    products: products.filter((p) => p.active && p.price_current).map((p) => ({ id: p.product_id, name: p.name, unit: p.unit,
      minimumQty: p.minimum_qty, priceMinor: p.price_minor, available: Number(p.stock) >= p.minimum_qty, imageKind: p.image_kind })) };
}

/** All identities and catalogue rows are synthetic fixtures in the dedicated CI database. */
export async function readTestCart(context: Context) {
  return transact(context, (client, principal) => view(client, principal, context.cartId, false));
}
export async function changeTestCart(context: Context, request: TestCartRequest) {
  validateContext(context); validateRequest(request);
  return transact(context, async (client, principal) => {
    const args = [principal.tenant, principal.buyer, context.cartId];
    const hash = digest(JSON.stringify(request.action === "SET"
      ? { action: request.action, productId: request.productId, quantity: request.quantity, expectedVersion: request.expectedVersion }
      : { action: request.action, expectedVersion: request.expectedVersion }));
    const prior = await client.query("SELECT request_hash FROM test_cart.operation WHERE tenant_id=$1 AND buyer_id=$2 AND cart_id=$3 AND key=$4", [...args, request.key]);
    if (prior.rowCount) {
      if (prior.rows[0].request_hash !== hash) reject();
      // A duplicate is rejected, never re-executed or represented as a new check.
      return reject();
    }
    if (principal.version !== request.expectedVersion) reject();
    if (request.action === "SET") {
      if (request.quantity === 0) {
        const deleted = await client.query("DELETE FROM test_cart.item WHERE tenant_id=$1 AND buyer_id=$2 AND cart_id=$3 AND product_id=$4", [...args, request.productId]);
        if (deleted.rowCount !== 1) reject();
      } else {
        const catalogue = await view(client, principal, context.cartId, false);
        const product = catalogue.products.find((p) => p.id === request.productId);
        if (!product) return reject();
        await client.query(`INSERT INTO test_cart.item (tenant_id,buyer_id,cart_id,product_id,quantity,price_snapshot_minor) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (tenant_id,buyer_id,cart_id,product_id) DO UPDATE SET quantity=EXCLUDED.quantity,price_snapshot_minor=EXCLUDED.price_snapshot_minor`,
        [...args, request.productId, request.quantity, product.priceMinor]);
      }
      const after = await view(client, principal, context.cartId, false);
      if (after.items.some((i) => i.issue !== null)) reject();
      await client.query("UPDATE test_cart.cart SET version=version+1 WHERE tenant_id=$1 AND buyer_id=$2 AND cart_id=$3", args);
      principal.version++;
    } else {
      const checked = await view(client, principal, context.cartId, false);
      if (!checked.ready) reject();
    }
    await client.query("INSERT INTO test_cart.operation (tenant_id,buyer_id,cart_id,key,request_hash) VALUES ($1,$2,$3,$4,$5)", [...args, request.key, hash]);
    await client.query("INSERT INTO test_cart.audit (tenant_id,buyer_id,cart_id,principal_id,action,version) VALUES ($1,$2,$3,$4,$5,$6)", [...args, principal.actor, request.action === "SET" ? "ITEM_CHANGED" : "CHECK_ONLY", principal.version]);
    return view(client, principal, context.cartId, false);
  });
}
