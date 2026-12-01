import { createHash, randomBytes } from "node:crypto";
import { Client } from "pg";
import { calculateLineTotal } from "../domain/money";
import { catalogueSearchTerms } from "../domain/catalogue-search";
import { parseCommerceAssistantTool, type CommerceAssistantTool } from "../domain/commerce-assistant-tools";

// Synthetic experiment ONLY. No route, worker or production service imports this
// module. It uses the existing application tables on the exact disposable CI DB;
// the fixture schema contains only synthetic identity/cart/confirmation bindings.
const DISPOSABLE_URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
type Channel = "website" | "whatsapp";
type Context = { token: string; cartId: string };
type Principal = { tenant: string; buyer: string; site: string; principal: string; channel: Channel; cartId: string; version: number; state: string };
type Product = { id: string; name: string; sku: string; unit: string; description: string | null; priceMinor: number; minimumMilli: number; stockMilli: number };
type CartItem = { productId: string; name: string; unit: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number; issue: string | null };
type CartView = { version: number; state: string; items: CartItem[]; subtotalMinor: number; ready: boolean };
type OrderView = { orderId: string; orderNumber: string; status: string; paymentStatus: string; totalMinor: number; currency: "KES"; replayed: boolean };
export type SyntheticToolResult =
  | { type: "products"; items: Array<{ id: string; name: string; unit: string; priceMinor: number; minimumMilli: number; available: boolean }> }
  | { type: "cart"; cart: CartView }
  | { type: "checkout_preview"; cart: CartView; confirmationToken: string; expiresInSeconds: number }
  | { type: "order"; order: OrderView }
  | { type: "handoff"; handoffId: string };

export class SyntheticCommerceRejected extends Error {
  constructor() { super("Synthetic commerce request rejected"); this.name = "SyntheticCommerceRejected"; }
}
function reject(): never { throw new SyntheticCommerceRejected(); }
const digest = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const randomId = (kind: string) => `syn_${kind}_${randomBytes(16).toString("hex")}`;
const syntheticId = (value: unknown, kind: string): value is string => typeof value === "string" && new RegExp(`^syn_${kind}_[a-f0-9]{32}$`).test(value);

function gate(): void {
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" ||
      process.env.JATA_FOODS_INTEGRATION !== "1" || process.env.ENABLE_DUAL_COMMERCE_DEMO !== "true" ||
      process.env.DATABASE_URL !== DISPOSABLE_URL) reject();
}
function contextValid(context: Context): void {
  if (!context || typeof context !== "object" || Array.isArray(context) || Object.keys(context).sort().join(",") !== "cartId,token" ||
      typeof context.token !== "string" || !/^[a-f0-9]{64}$/.test(context.token) || !syntheticId(context.cartId, "cart")) reject();
}
function fixed(value: string, places: number): number {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return reject();
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > places && /[1-9]/.test(fraction.slice(places))) return reject();
  const amount = BigInt(whole) * (10n ** BigInt(places)) + BigInt((fraction.slice(0, places) + "0".repeat(places)).slice(0, places) || "0");
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) return reject();
  return Number(amount);
}
function money(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) return reject();
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

/** All authentication, cart locking, scope checks, business writes and audit share one transaction. */
async function transact<T>(channel: Channel, context: Context, fn: (c: Client, p: Principal) => Promise<T>): Promise<T> {
  gate(); contextValid(context);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const c = new Client({ connectionString: DISPOSABLE_URL.replace("?schema=public", ""), connectionTimeoutMillis: 3000,
      application_name: `jata_synthetic_dual_${channel}` });
    c.on("error", () => { /* surfaced by the active query; never log connection data */ });
    try {
      await c.connect();
      const target = await c.query("SELECT current_database() AS db, current_user AS username");
      if (target.rows[0]?.db !== "jata_foods_ci" || target.rows[0]?.username !== "ci") reject();
      await c.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      try {
        await c.query("SET LOCAL lock_timeout = '8s'");
        await c.query("SET LOCAL statement_timeout = '12s'");
        const auth = await c.query(`SELECT t.id AS tenant, t.buyer_id AS buyer, t.site_id AS site,
          s.principal_id AS principal, c.id AS cart_id, c.version, c.state
          FROM dual_commerce_demo.session s
          JOIN dual_commerce_demo.membership m ON m.tenant_id=s.tenant_id AND m.principal_id=s.principal_id
          JOIN dual_commerce_demo.tenant t ON t.id=s.tenant_id
          JOIN dual_commerce_demo.cart c ON c.tenant_id=t.id AND c.id=$3
          JOIN public."Buyer" b ON b.id=t.buyer_id AND b.status='ACTIVE'
          JOIN public."DeliverySite" d ON d.id=t.site_id AND d."buyerId"=b.id AND d."isActive"=true
          WHERE s.token_hash=$1 AND s.channel=$2 AND NOT s.revoked AND s.expires_at > clock_timestamp() AND m.active
          FOR SHARE OF s,m,t,b,d FOR UPDATE OF c`, [digest(context.token), channel, context.cartId]);
        if (auth.rowCount !== 1) reject();
        const row = auth.rows[0];
        if (!syntheticId(row.tenant, "tenant") || !syntheticId(row.buyer, "buyer") || !syntheticId(row.site, "site") ||
            !syntheticId(row.principal, "principal") || !syntheticId(row.cart_id, "cart")) reject();
        const principal: Principal = { tenant: row.tenant, buyer: row.buyer, site: row.site, principal: row.principal,
          channel, cartId: row.cart_id, version: row.version, state: row.state };
        const result = await fn(c, principal);
        await c.query("COMMIT");
        return result;
      } catch (error) { await c.query("ROLLBACK"); throw error; }
    } catch (error) {
      // Only definitely aborted serialization/deadlock transactions are retried.
      // An uncertain COMMIT or transport result is never treated as a safe retry.
      if (error && typeof error === "object" && "code" in error && ["40001", "40P01"].includes(String(error.code))) {
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1))); continue;
        }
        // Exhaustion is still a definite transaction abort, not a successful
        // checkout or a reason to retry an uncertain transport/COMMIT outcome.
        // Expose the same generic refusal as other synthetic safety gates.
        reject();
      }
      throw error;
    } finally { await c.end(); }
  }
  return reject();
}

async function audit(c: Client, p: Principal, action: string): Promise<void> {
  await c.query(`INSERT INTO public."AuditEvent" (id,action,"entityType","entityId",metadata)
    VALUES ($1,$2,'SyntheticCommerceTenant',$3,$4::jsonb)`,
  [randomId("audit"), `SYNTHETIC_COMMERCE_${action}`, p.tenant,
    JSON.stringify({ synthetic: true, channel: p.channel, principalId: p.principal, cartId: p.cartId })]);
}

async function product(c: Client, p: Principal, productId: string): Promise<Product | null> {
  if (!syntheticId(productId, "product")) return null;
  const result = await c.query(`SELECT p.id,p.name,p.sku,p.description,p."baseUnit" AS unit
    FROM dual_commerce_demo.catalogue sc JOIN public."Product" p ON p.id=sc.product_id
    WHERE sc.tenant_id=$1 AND p.id=$2 AND p.status='ACTIVE' FOR SHARE OF p,sc`, [p.tenant, productId]);
  if (result.rowCount !== 1) return null;
  const prices = await c.query(`SELECT "unitPrice"::text AS price, "minimumQty"::text AS minimum
    FROM public."ProductPrice" WHERE "productId"=$1 AND "buyerId" IS NULL AND "isActive" AND currency='KES'
      AND "validFrom" <= clock_timestamp() AND ("validUntil" IS NULL OR "validUntil" > clock_timestamp())
    ORDER BY "validFrom" DESC,id FOR SHARE`, [productId]);
  // The demo refuses overlapping prices instead of choosing an arbitrary tier.
  if (prices.rowCount !== 1) return null;
  const priceMinor = fixed(prices.rows[0].price, 2);
  const minimumMilli = fixed(prices.rows[0].minimum, 3);
  if (priceMinor > 100_000_000 || minimumMilli < 1 || minimumMilli > 1_000_000) return null;
  const stock = await c.query(`SELECT COALESCE(SUM(l."quantityAvailable"),0)::text AS quantity
    FROM public."StockLot" l JOIN public."InventoryLocation" i ON i.id=l."locationId"
    JOIN dual_commerce_demo.location sl ON sl.location_id=i.id AND sl.tenant_id=$1
    WHERE l."productId"=$2 AND l.status='AVAILABLE' AND l."quantityAvailable">0 AND i."isActive"
      AND (l."expiryAt" IS NULL OR l."expiryAt">clock_timestamp())`, [p.tenant, productId]);
  const row = result.rows[0];
  if (typeof row.name !== "string" || row.name.length > 160 || typeof row.sku !== "string" || row.sku.length > 128 ||
      typeof row.unit !== "string" || row.unit.length > 40 || (row.description !== null && (typeof row.description !== "string" || row.description.length > 1000))) return null;
  return { id: row.id, name: row.name, sku: row.sku, description: row.description, unit: row.unit,
    priceMinor, minimumMilli, stockMilli: fixed(stock.rows[0].quantity, 3) };
}

function visibleProduct(item: Product) {
  // The experiment permits whole units only; fractional stock below one
  // sellable whole unit must not be shown as available.
  const minimumWholeMilli = Math.max(1, Math.ceil(item.minimumMilli / 1000)) * 1000;
  return { id: item.id, name: item.name, unit: item.unit, priceMinor: item.priceMinor,
    minimumMilli: item.minimumMilli, available: item.stockMilli >= minimumWholeMilli };
}

async function search(c: Client, p: Principal, query: string) {
  const rows = await c.query(`SELECT p.id,p.name,p.sku,COALESCE(p.description,'') AS description
    FROM dual_commerce_demo.catalogue sc JOIN public."Product" p ON p.id=sc.product_id
    WHERE sc.tenant_id=$1 AND p.status='ACTIVE' ORDER BY p.name,p.id LIMIT 51`, [p.tenant]);
  if (rows.rows.length > 50) reject();
  // This is deterministic matching, not a deployed AI model or a live
  // catalogue search boundary.
  const terms = catalogueSearchTerms(query);
  const matches = rows.rows.map((row) => {
    const text = `${row.name} ${row.sku} ${row.description}`.normalize("NFKC").toLowerCase();
    return { row, score: terms.filter((term) => text.includes(term)).length };
  }).filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name)).slice(0, 10);
  const items = [];
  for (const match of matches) { const item = await product(c, p, match.row.id); if (item) items.push(visibleProduct(item)); }
  await audit(c, p, "SEARCH");
  return { type: "products" as const, items };
}

async function cartView(c: Client, p: Principal): Promise<CartView> {
  const rows = await c.query(`SELECT product_id,quantity,price_minor FROM dual_commerce_demo.item
    WHERE tenant_id=$1 AND cart_id=$2 ORDER BY product_id`, [p.tenant, p.cartId]);
  if (rows.rows.length > 20) reject();
  const items: CartItem[] = [];
  for (const row of rows.rows) {
    const item = await product(c, p, row.product_id);
    if (!item) reject();
    const quantity = Number(row.quantity);
    const issue = item.priceMinor !== row.price_minor ? "Price changed" :
      quantity * 1000 < item.minimumMilli || quantity * 1000 > item.stockMilli ? "Unavailable or below minimum" : null;
    items.push({ productId: item.id, name: item.name, unit: item.unit, quantity, unitPriceMinor: item.priceMinor,
      lineTotalMinor: calculateLineTotal(item.priceMinor, quantity * 1000), issue });
  }
  const subtotalMinor = items.reduce((sum, item) => sum + item.lineTotalMinor, 0);
  if (!Number.isSafeInteger(subtotalMinor)) reject();
  return { version: p.version, state: p.state, items, subtotalMinor,
    ready: p.state === "OPEN" && items.length > 0 && items.every((item) => item.issue === null) };
}

async function setItem(c: Client, p: Principal, args: Extract<CommerceAssistantTool, { name: "set_cart_item" }>["arguments"]) {
  if (p.state !== "OPEN" || p.version !== args.expectedVersion || !syntheticId(args.productId, "product")) reject();
  if (args.quantity === 0) {
    const deleted = await c.query("DELETE FROM dual_commerce_demo.item WHERE tenant_id=$1 AND cart_id=$2 AND product_id=$3", [p.tenant, p.cartId, args.productId]);
    if (deleted.rowCount !== 1) reject();
  } else {
    const item = await product(c, p, args.productId);
    if (!item || args.quantity * 1000 < item.minimumMilli || args.quantity * 1000 > item.stockMilli) reject();
    await c.query(`INSERT INTO dual_commerce_demo.item (tenant_id,cart_id,product_id,quantity,price_minor) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (tenant_id,cart_id,product_id) DO UPDATE SET quantity=EXCLUDED.quantity,price_minor=EXCLUDED.price_minor`,
    [p.tenant, p.cartId, args.productId, args.quantity, item.priceMinor]);
  }
  const beforeIncrement = await cartView(c, p);
  if (beforeIncrement.items.some((item) => item.issue !== null)) reject();
  const updated = await c.query("UPDATE dual_commerce_demo.cart SET version=version+1 WHERE tenant_id=$1 AND id=$2 AND version=$3 AND state='OPEN'", [p.tenant, p.cartId, p.version]);
  if (updated.rowCount !== 1) reject();
  p.version += 1;
  await audit(c, p, "CART_CHANGED");
  return { type: "cart" as const, cart: await cartView(c, p) };
}

async function prepare(c: Client, p: Principal, version: number) {
  if (p.state !== "OPEN" || p.version !== version) reject();
  const cart = await cartView(c, p);
  if (!cart.ready) reject();
  const token = randomBytes(32).toString("hex");
  await c.query(`INSERT INTO dual_commerce_demo.confirmation
    (token_hash,tenant_id,principal_id,channel,cart_id,cart_version,total_minor,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '5 minutes')`,
  [digest(token), p.tenant, p.principal, p.channel, p.cartId, p.version, cart.subtotalMinor]);
  await audit(c, p, "CHECKOUT_PREPARED");
  return { type: "checkout_preview" as const, cart, confirmationToken: token, expiresInSeconds: 300 };
}

async function orderView(c: Client, p: Principal, orderId: string, replayed: boolean): Promise<OrderView> {
  if (!syntheticId(orderId, "order")) reject();
  const result = await c.query(`SELECT o.id,o."orderNumber",o.status,o.total::text,o.currency,
      pay.status AS payment_status,pay.amount::text AS payment_amount,pay.currency AS payment_currency,pay."verifiedAt" AS verified_at
    FROM dual_commerce_demo.order_scope os JOIN public."CustomerOrder" o ON o.id=os.order_id
    JOIN public."Payment" pay ON pay."orderId"=o.id AND pay.provider='SYNTHETIC_NO_PROVIDER'
    WHERE os.tenant_id=$1 AND o.id=$2 AND o."buyerId"=$3`, [p.tenant, orderId, p.buyer]);
  if (result.rowCount !== 1) reject();
  const row = result.rows[0];
  // The demonstration has no payment provider or verification authority. Any
  // externally modified status, verification timestamp or amount is refused;
  // it must never turn a fabricated fixture update into a "paid" claim.
  if (row.currency !== "KES" || row.payment_currency !== "KES" || row.status !== "AWAITING_PAYMENT" ||
      row.payment_status !== "PENDING" || row.verified_at !== null || fixed(row.total, 2) !== fixed(row.payment_amount, 2)) reject();
  return { orderId: row.id, orderNumber: row.orderNumber, status: row.status, paymentStatus: row.payment_status,
    totalMinor: fixed(row.total, 2), currency: "KES", replayed };
}

async function execute(c: Client, p: Principal, call: CommerceAssistantTool): Promise<SyntheticToolResult> {
  switch (call.name) {
    case "search_products": return search(c, p, call.arguments.query);
    case "compare_products": {
      const items = [];
      for (const id of call.arguments.productIds) { const item = await product(c, p, id); if (!item) reject(); items.push(visibleProduct(item)); }
      await audit(c, p, "COMPARE"); return { type: "products", items };
    }
    case "read_cart": { const cart = await cartView(c, p); await audit(c, p, "CART_READ"); return { type: "cart", cart }; }
    case "set_cart_item": return setItem(c, p, call.arguments);
    case "prepare_checkout": return prepare(c, p, call.arguments.expectedVersion);
    case "lookup_order": { const order = await orderView(c, p, call.arguments.orderId, false); await audit(c, p, "ORDER_READ"); return { type: "order", order }; }
    case "request_human": {
      const id = randomId("handoff");
      await c.query("INSERT INTO dual_commerce_demo.handoff (id,tenant_id,cart_id,reason,channel) VALUES ($1,$2,$3,$4,$5)",
        [id, p.tenant, p.cartId, call.arguments.reason, p.channel]);
      await audit(c, p, "HANDOFF_REQUESTED"); return { type: "handoff", handoffId: id };
    }
  }
}

async function run(channel: Channel, context: Context, proposed: unknown): Promise<SyntheticToolResult> {
  gate(); const call = parseCommerceAssistantTool(proposed); if (!call) reject();
  return transact(channel, context, (c, p) => execute(c, p, call));
}

/** These adapters are test-only; no real website route or Meta webhook invokes them. */
export const runSyntheticWebsiteTool = (context: Context, proposed: unknown) => run("website", context, proposed);
export const runSyntheticWhatsAppTool = (context: Context, proposed: unknown) => run("whatsapp", context, proposed);

export interface SyntheticConfirmation { confirmationToken: string; idempotencyKey: string; explicitCustomerConfirmation: true }
async function confirm(channel: Channel, context: Context, input: SyntheticConfirmation): Promise<OrderView> {
  gate();
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join(",") !== "confirmationToken,explicitCustomerConfirmation,idempotencyKey" ||
      input.explicitCustomerConfirmation !== true || typeof input.confirmationToken !== "string" || typeof input.idempotencyKey !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.confirmationToken) || !/^[a-f0-9]{32}$/.test(input.idempotencyKey)) reject();
  return transact(channel, context, async (c, p) => {
    const scope = `synthetic.commerce.order.${p.tenant}`;
    const key = digest(input.idempotencyKey);
    const requestHash = digest(JSON.stringify({ channel, cartId: p.cartId, confirmationHash: digest(input.confirmationToken) }));
    // Serialize the same key even across different carts in this tenant.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${scope}:${key}`]);
    const prior = await c.query('SELECT "requestHash",response FROM public."IdempotencyRecord" WHERE scope=$1 AND key=$2', [scope, key]);
    if (prior.rowCount) {
      if (prior.rows[0].requestHash !== requestHash || !syntheticId(prior.rows[0].response?.orderId, "order")) reject();
      const replay = await orderView(c, p, prior.rows[0].response.orderId, true);
      await audit(c, p, "ORDER_REPLAY"); return replay;
    }
    if (p.state !== "OPEN") reject();
    const confirmation = await c.query(`SELECT cart_version,total_minor::text FROM dual_commerce_demo.confirmation
      WHERE token_hash=$1 AND tenant_id=$2 AND principal_id=$3 AND channel=$4 AND cart_id=$5
        AND NOT consumed AND expires_at>clock_timestamp() FOR UPDATE`,
    [digest(input.confirmationToken), p.tenant, p.principal, channel, p.cartId]);
    if (confirmation.rowCount !== 1 || confirmation.rows[0].cart_version !== p.version) reject();
    const cart = await cartView(c, p);
    if (!cart.ready || BigInt(confirmation.rows[0].total_minor) !== BigInt(cart.subtotalMinor)) reject();
    const orderId = randomId("order");
    const orderNumber = `SYN-${randomBytes(8).toString("hex").toUpperCase()}`;

    // Stable product and FEFO lot order prevents competing carts overselling in
    // this direct-PostgreSQL experiment. Nothing here establishes production RLS.
    for (const item of [...cart.items].sort((a, b) => a.productId.localeCompare(b.productId))) {
      const lots = await c.query(`SELECT l.id,l."locationId",l."quantityAvailable"::text AS quantity
        FROM public."StockLot" l JOIN public."InventoryLocation" i ON i.id=l."locationId"
        JOIN dual_commerce_demo.location sl ON sl.location_id=i.id AND sl.tenant_id=$1
        WHERE l."productId"=$2 AND l.status='AVAILABLE' AND l."quantityAvailable">0 AND i."isActive"
          AND (l."expiryAt" IS NULL OR l."expiryAt">clock_timestamp())
        ORDER BY l."expiryAt" ASC NULLS LAST,l."receivedAt",l.id LIMIT 101 FOR UPDATE OF l FOR SHARE OF i,sl`, [p.tenant, item.productId]);
      if (lots.rows.length > 100) reject();
      let remaining = item.quantity * 1000;
      for (const lot of lots.rows) {
        if (!syntheticId(lot.id, "lot") || !syntheticId(lot.locationId, "location")) reject();
        const used = Math.min(remaining, fixed(lot.quantity, 3));
        if (used <= 0) continue;
        const updated = await c.query(`UPDATE public."StockLot" SET "quantityAvailable"="quantityAvailable"-($2::numeric/1000)
          WHERE id=$1 AND "quantityAvailable">=($2::numeric/1000)`, [lot.id, used]);
        if (updated.rowCount !== 1) reject();
        await c.query(`INSERT INTO public."StockMovement" (id,"lotId","locationId",type,quantity,reference,reason)
          VALUES ($1,$2,$3,'RESERVATION',$4::numeric/1000,$5,'Synthetic demo only')`, [randomId("movement"), lot.id, lot.locationId, used, orderId]);
        remaining -= used;
        if (remaining === 0) break;
      }
      if (remaining !== 0) reject();
    }
    await c.query(`INSERT INTO public."CustomerOrder"
      (id,"orderNumber","buyerId","deliverySiteId",status,currency,subtotal,"deliveryFee","discountTotal",total,"confirmedAt","updatedAt")
      VALUES ($1,$2,$3,$4,'AWAITING_PAYMENT','KES',$5::numeric,0,0,$5::numeric,clock_timestamp(),clock_timestamp())`,
    [orderId, orderNumber, p.buyer, p.site, money(cart.subtotalMinor)]);
    for (const item of cart.items) {
      await c.query(`INSERT INTO public."OrderLine" (id,"orderId","productId",quantity,"unitPrice","lineTotal","fulfilmentMode")
        VALUES ($1,$2,$3,$4,$5::numeric,$6::numeric,'JATA_STOCK')`,
      [randomId("line"), orderId, item.productId, item.quantity, money(item.unitPriceMinor), money(item.lineTotalMinor)]);
    }
    await c.query(`INSERT INTO public."Payment" (id,"orderId",provider,"idempotencyKey",amount,currency,status,"updatedAt")
      VALUES ($1,$2,'SYNTHETIC_NO_PROVIDER',$3,$4::numeric,'KES','PENDING',clock_timestamp())`,
    [randomId("payment"), orderId, randomId("paykey"), money(cart.subtotalMinor)]);
    await c.query("INSERT INTO dual_commerce_demo.order_scope (tenant_id,cart_id,order_id) VALUES ($1,$2,$3)", [p.tenant, p.cartId, orderId]);
    await c.query("UPDATE dual_commerce_demo.confirmation SET consumed=true WHERE token_hash=$1", [digest(input.confirmationToken)]);
    const changed = await c.query("UPDATE dual_commerce_demo.cart SET state='ORDERED',version=version+1 WHERE tenant_id=$1 AND id=$2 AND version=$3 AND state='OPEN'", [p.tenant, p.cartId, p.version]);
    if (changed.rowCount !== 1) reject();
    await c.query('INSERT INTO public."IdempotencyRecord" (id,scope,key,"requestHash",response) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [randomId("idempotency"), scope, key, requestHash, JSON.stringify({ orderId })]);
    await audit(c, p, "ORDER_CONFIRMED");
    return orderView(c, p, orderId, false);
  });
}

/** Customer action, deliberately separate from the assistant tool dispatcher. */
export const confirmSyntheticWebsite = (context: Context, input: SyntheticConfirmation) => confirm("website", context, input);
export const confirmSyntheticWhatsApp = (context: Context, input: SyntheticConfirmation) => confirm("whatsapp", context, input);

/** Meta-shaped, deliberately non-sendable example: no recipient or transport.
 * The display is built from a fresh authorized database search, not a model's
 * supplied product names or prices. This is not a live Meta integration. */
export async function previewSyntheticWhatsAppCatalogue(context: Context, query: string) {
  const result = await run("whatsapp", context, { name: "search_products", arguments: { query } });
  if (result.type !== "products" || result.items.length < 1 || result.items.length > 10) reject();
  return { synthetic: true, messaging_product: "whatsapp", recipient_type: "individual", type: "interactive",
    interactive: { type: "list", body: { text: "Synthetic demo products; not a live catalogue." },
      action: { button: "View products", sections: [{ title: "Synthetic products", rows: result.items.map((item) => ({
        id: item.id, title: item.name.slice(0, 24), description: `KES ${money(item.priceMinor)} / ${item.unit}`.slice(0, 72),
      })) }] } } };
}
