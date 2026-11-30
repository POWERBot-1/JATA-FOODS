import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import {
  confirmSyntheticWebsite, confirmSyntheticWhatsApp, runSyntheticWebsiteTool, runSyntheticWhatsAppTool,
  SyntheticCommerceRejected, previewSyntheticWhatsAppCatalogue, type SyntheticToolResult,
} from "./dual-commerce-demo.test-support";

const URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === URL;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Exact disposable commerce CI database required");
const c = new Client({ connectionString: URL.replace("?schema=public", ""), connectionTimeoutMillis: 3000 });
c.on("error", () => { /* active queries surface errors */ });
const db = createDbClient(URL);
const saved = { NODE_ENV: process.env.NODE_ENV, JATA_FOODS_ENV: process.env.JATA_FOODS_ENV, ENABLE_DUAL_COMMERCE_DEMO: process.env.ENABLE_DUAL_COMMERCE_DEMO };
const id = (kind: string) => `syn_${kind}_${randomBytes(16).toString("hex")}`;
const token = () => randomBytes(32).toString("hex");
const key = () => randomBytes(16).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Fixture = { tenant: string; buyer: string; site: string; principal: string; category: string; location: string;
  tomato: string; rice: string; tomatoPrice: string; ricePrice: string; tomatoLot: string; riceLot: string;
  webCart: string; waCart: string; webToken: string; waToken: string };
const fixtures: Fixture[] = [];
let connected = false;

async function fixture(stock = 10): Promise<Fixture> {
  const f: Fixture = { tenant: id("tenant"), buyer: id("buyer"), site: id("site"), principal: id("principal"),
    category: id("category"), location: id("location"), tomato: id("product"), rice: id("product"),
    tomatoPrice: id("price"), ricePrice: id("price"), tomatoLot: id("lot"), riceLot: id("lot"),
    webCart: id("cart"), waCart: id("cart"), webToken: token(), waToken: token() };
  fixtures.push(f);
  await db.buyer.create({ data: { id: f.buyer, legalName: `Synthetic buyer ${f.buyer}`, businessType: "SYNTHETIC_DEMO", status: "ACTIVE" } });
  await db.deliverySite.create({ data: { id: f.site, buyerId: f.buyer, label: "Synthetic site", county: "Synthetic", locality: "Test",
    addressText: "Synthetic address; no delivery", isActive: true } });
  await db.productCategory.create({ data: { id: f.category, name: `Synthetic category ${f.category}`, slug: f.category } });
  for (const [productId, name, priceId, amount] of [
    [f.tomato, "Synthetic tomatoes", f.tomatoPrice, "125.00"],
    [f.rice, "Synthetic rice", f.ricePrice, "240.00"],
  ] as const) {
    await db.product.create({ data: { id: productId, categoryId: f.category, sku: `SYN-${productId}`, name,
      description: `${name} for an isolated test`, baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE" } });
    await db.productPrice.create({ data: { id: priceId, productId, unitPrice: amount, currency: "KES", minimumQty: 1, isActive: true } });
  }
  await db.inventoryLocation.create({ data: { id: f.location, name: `Synthetic location ${f.location}`, locationType: "SYNTHETIC", county: "Synthetic", isActive: true } });
  for (const [lotId, productId, quantity] of [[f.tomatoLot, f.tomato, stock], [f.riceLot, f.rice, 8]] as const) {
    await db.stockLot.create({ data: { id: lotId, productId, locationId: f.location, lotCode: `SYN-${lotId}`,
      quantityReceived: quantity, quantityAvailable: quantity, status: "AVAILABLE" } });
  }
  await c.query("INSERT INTO dual_commerce_demo.tenant (id,buyer_id,site_id) VALUES ($1,$2,$3)", [f.tenant, f.buyer, f.site]);
  await c.query("INSERT INTO dual_commerce_demo.membership (tenant_id,principal_id) VALUES ($1,$2)", [f.tenant, f.principal]);
  for (const [channel, secret] of [["website", f.webToken], ["whatsapp", f.waToken]]) {
    await c.query("INSERT INTO dual_commerce_demo.session (token_hash,tenant_id,principal_id,channel,expires_at) VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 hour')",
      [digest(secret), f.tenant, f.principal, channel]);
  }
  for (const productId of [f.tomato, f.rice]) await c.query("INSERT INTO dual_commerce_demo.catalogue (tenant_id,product_id) VALUES ($1,$2)", [f.tenant, productId]);
  await c.query("INSERT INTO dual_commerce_demo.location (tenant_id,location_id) VALUES ($1,$2)", [f.tenant, f.location]);
  for (const cartId of [f.webCart, f.waCart]) await c.query("INSERT INTO dual_commerce_demo.cart (tenant_id,id) VALUES ($1,$2)", [f.tenant, cartId]);
  return f;
}
const web = (f: Fixture) => ({ token: f.webToken, cartId: f.webCart });
const wa = (f: Fixture) => ({ token: f.waToken, cartId: f.waCart });
const set = (productId: string, quantity: number, expectedVersion = 0) => ({ name: "set_cart_item", arguments: { productId, quantity, expectedVersion } });
const preview = (expectedVersion = 1) => ({ name: "prepare_checkout", arguments: { expectedVersion } });
const confirmInput = (value: Extract<SyntheticToolResult, { type: "checkout_preview" }>, idempotencyKey = key()) =>
  ({ confirmationToken: value.confirmationToken, idempotencyKey, explicitCustomerConfirmation: true as const });
function expectPreview(result: SyntheticToolResult): asserts result is Extract<SyntheticToolResult, { type: "checkout_preview" }> {
  expect(result.type).toBe("checkout_preview");
}
async function quantity(lotId: string): Promise<string> {
  const result = await c.query('SELECT "quantityAvailable"::text AS quantity FROM public."StockLot" WHERE id=$1', [lotId]);
  return result.rows[0].quantity;
}
async function waitForBlockedBackend(applicationName: string, holderPid?: number): Promise<{ pid: number; blockers: number[] }> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await c.query(`SELECT pid,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE application_name=$1
      AND state='active' AND wait_event_type='Lock' AND ($2::integer IS NULL OR $2::integer=ANY(pg_blocking_pids(pid)))`, [applicationName, holderPid ?? null]);
    if (result.rowCount === 1 && result.rows[0].blockers.length > 0) return result.rows[0];
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("Expected synthetic PostgreSQL lock wait was not observed");
}

async function cleanup(): Promise<void> {
  const tenants = fixtures.map((f) => f.tenant), buyers = fixtures.map((f) => f.buyer);
  const products = fixtures.flatMap((f) => [f.tomato, f.rice]), lots = fixtures.flatMap((f) => [f.tomatoLot, f.riceLot]);
  const orderRows = await c.query('SELECT id FROM public."CustomerOrder" WHERE "buyerId"=ANY($1::text[])', [buyers]);
  const orders = orderRows.rows.map((r) => r.id);
  for (const table of ["confirmation", "handoff", "order_scope", "item", "cart", "session", "membership", "catalogue", "location"]) {
    await c.query(`DELETE FROM dual_commerce_demo.${table} WHERE tenant_id=ANY($1::text[])`, [tenants]);
  }
  await c.query("DELETE FROM dual_commerce_demo.tenant WHERE id=ANY($1::text[])", [tenants]);
  await c.query('DELETE FROM public."AuditEvent" WHERE "entityType"=$1 AND "entityId"=ANY($2::text[]) AND action LIKE $3', ["SyntheticCommerceTenant", tenants, "SYNTHETIC_COMMERCE_%"]);
  await c.query('DELETE FROM public."IdempotencyRecord" WHERE scope=ANY($1::text[])', [tenants.map((t) => `synthetic.commerce.order.${t}`)]);
  await c.query('DELETE FROM public."Payment" WHERE "orderId"=ANY($1::text[])', [orders]);
  await c.query('DELETE FROM public."OrderLine" WHERE "orderId"=ANY($1::text[])', [orders]);
  await c.query('DELETE FROM public."CustomerOrder" WHERE id=ANY($1::text[])', [orders]);
  await c.query('DELETE FROM public."StockMovement" WHERE "lotId"=ANY($1::text[])', [lots]);
  await c.query('DELETE FROM public."StockLot" WHERE id=ANY($1::text[])', [lots]);
  await c.query('DELETE FROM public."ProductPrice" WHERE "productId"=ANY($1::text[])', [products]);
  await c.query('DELETE FROM public."Product" WHERE id=ANY($1::text[])', [products]);
  await c.query('DELETE FROM public."InventoryLocation" WHERE id=ANY($1::text[])', [fixtures.map((f) => f.location)]);
  await c.query('DELETE FROM public."DeliverySite" WHERE id=ANY($1::text[])', [fixtures.map((f) => f.site)]);
  await c.query('DELETE FROM public."Buyer" WHERE id=ANY($1::text[])', [buyers]);
  await c.query('DELETE FROM public."ProductCategory" WHERE id=ANY($1::text[])', [fixtures.map((f) => f.category)]);
}

describe.skipIf(!enabled)("synthetic dual-channel commerce on existing application tables", () => {
  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", ENABLE_DUAL_COMMERCE_DEMO: "true" });
    await c.connect(); connected = true;
    const target = await c.query("SELECT current_database() AS db,current_user AS username");
    if (target.rows[0]?.db !== "jata_foods_ci" || target.rows[0]?.username !== "ci") throw new Error("Not the disposable CI fixture");
    await c.query(await readFile("scripts/ci/dual-commerce-demo-fixture.sql", "utf8"));
  });
  afterAll(async () => {
    try { if (connected && fixtures.length) await cleanup(); }
    finally {
      await Promise.all([db.$disconnect(), c.end()]);
      for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: value }); }
    }
  });

  it("demonstrates website and WhatsApp test orders against the same existing order and stock tables", async () => {
    const f = await fixture();
    const found = await runSyntheticWebsiteTool(web(f), { name: "search_products", arguments: { query: "I need fresh tomatoes" } });
    expect(found.type).toBe("products");
    if (found.type !== "products") throw new Error("Expected products");
    expect(found.items).toEqual([expect.objectContaining({ id: f.tomato, name: "Synthetic tomatoes", priceMinor: 12500, available: true })]);
    const foundWa = await runSyntheticWhatsAppTool(wa(f), { name: "search_products", arguments: { query: "tomatoes" } });
    expect(foundWa.type).toBe("products");
    if (foundWa.type !== "products") throw new Error("Expected products");
    const message = await previewSyntheticWhatsAppCatalogue(wa(f), "tomatoes");
    expect(message).toMatchObject({ synthetic: true, messaging_product: "whatsapp", type: "interactive", interactive: { type: "list" } });
    expect(message.interactive.action.sections[0].rows[0].description).toContain("KES 125.00");
    expect(message).not.toHaveProperty("to"); // A display fixture cannot be sent to Meta.
    const comparison = await runSyntheticWebsiteTool(web(f), { name: "compare_products", arguments: { productIds: [f.tomato, f.rice] } });
    expect(comparison.type === "products" && comparison.items).toHaveLength(2);

    expect((await runSyntheticWebsiteTool(web(f), set(f.tomato, 2))).type).toBe("cart");
    expect((await runSyntheticWhatsAppTool(wa(f), set(f.tomato, 3))).type).toBe("cart");
    const websitePreview = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(websitePreview);
    const whatsappPreview = await runSyntheticWhatsAppTool(wa(f), preview()); expectPreview(whatsappPreview);
    expect(websitePreview.cart.subtotalMinor).toBe(25000);
    expect(whatsappPreview.cart.subtotalMinor).toBe(37500);
    await expect(runSyntheticWebsiteTool(web(f), { name: "confirm_checkout", arguments: { token: websitePreview.confirmationToken } })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect((await db.customerOrder.count({ where: { buyerId: f.buyer } }))).toBe(0);

    const websiteOrder = await confirmSyntheticWebsite(web(f), confirmInput(websitePreview));
    const whatsappInput = confirmInput(whatsappPreview);
    const whatsappOrder = await confirmSyntheticWhatsApp(wa(f), whatsappInput);
    expect(websiteOrder).toMatchObject({ status: "AWAITING_PAYMENT", paymentStatus: "PENDING", totalMinor: 25000 });
    expect(whatsappOrder).toMatchObject({ status: "AWAITING_PAYMENT", paymentStatus: "PENDING", totalMinor: 37500 });
    expect(await confirmSyntheticWhatsApp(wa(f), whatsappInput)).toMatchObject({ orderId: whatsappOrder.orderId, replayed: true });
    const crossChannelLookup = await runSyntheticWhatsAppTool(wa(f), { name: "lookup_order", arguments: { orderId: websiteOrder.orderId } });
    expect(crossChannelLookup).toMatchObject({ type: "order", order: { orderId: websiteOrder.orderId } });
    expect(await quantity(f.tomatoLot)).toBe("5.000");
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(2);
    expect(await db.stockMovement.count({ where: { lotId: f.tomatoLot, type: "RESERVATION" } })).toBe(2);
    expect(await db.payment.count({ where: { orderId: { in: [websiteOrder.orderId, whatsappOrder.orderId] }, status: "PENDING", verifiedAt: null } })).toBe(2);
    await expect(runSyntheticWhatsAppTool(wa(f), { name: "mark_paid", arguments: { orderId: whatsappOrder.orderId } })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect((await db.payment.findFirstOrThrow({ where: { orderId: whatsappOrder.orderId } })).status).toBe("PENDING");
    const events = await db.auditEvent.findMany({ where: { entityType: "SyntheticCommerceTenant", entityId: f.tenant, action: "SYNTHETIC_COMMERCE_ORDER_CONFIRMED" } });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.metadata)).toEqual(expect.arrayContaining([
      expect.objectContaining({ synthetic: true, channel: "website", principalId: f.principal, cartId: f.webCart }),
      expect.objectContaining({ synthetic: true, channel: "whatsapp", principalId: f.principal, cartId: f.waCart }),
    ]));
    console.info("SYNTHETIC DEMO:", JSON.stringify({ product: "Synthetic tomatoes", initialStockKg: 10,
      website: { quantityKg: 2, order: websiteOrder.orderNumber, totalKES: "250.00", payment: "PENDING" },
      whatsapp: { quantityKg: 3, order: whatsappOrder.orderNumber, totalKES: "375.00", payment: "PENDING" },
      sharedRemainingStockKg: 5, sharedOrders: 2, noRealMessagesOrPayments: true }));
  });

  it("prevents competing confirmed carts from overselling shared stock", async () => {
    const f = await fixture(3);
    await runSyntheticWebsiteTool(web(f), set(f.tomato, 2)); await runSyntheticWhatsAppTool(wa(f), set(f.tomato, 2));
    const a = await runSyntheticWebsiteTool(web(f), preview()); const b = await runSyntheticWhatsAppTool(wa(f), preview());
    expectPreview(a); expectPreview(b);
    const blocker = new Client({ connectionString: URL.replace("?schema=public", ""), application_name: `syn_stock_hold_${randomBytes(6).toString("hex")}` });
    blocker.on("error", () => {});
    let attempts: Array<ReturnType<typeof confirmSyntheticWebsite>> = [];
    try {
      await blocker.connect();
      await blocker.query("BEGIN");
      const holderPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query('SELECT id FROM public."StockLot" WHERE id=$1 FOR UPDATE', [f.tomatoLot]);
      attempts = [confirmSyntheticWebsite(web(f), confirmInput(a)), confirmSyntheticWhatsApp(wa(f), confirmInput(b))];
      for (const attempt of attempts) void attempt.catch(() => {});
      const siteWait = await waitForBlockedBackend("jata_synthetic_dual_website");
      const waWait = await waitForBlockedBackend("jata_synthetic_dual_whatsapp");
      // Both checkouts must be waiting on the held lot, directly or behind the
      // other checkout. This proves the test actually exercised an overlap.
      expect(siteWait.blockers.some((pid) => pid === holderPid || pid === waWait.pid)).toBe(true);
      expect(waWait.blockers.some((pid) => pid === holderPid || pid === siteWait.pid)).toBe(true);
      expect([...siteWait.blockers, ...waWait.blockers]).toContain(holderPid);
      await blocker.query("COMMIT");
      const results = await Promise.allSettled(attempts);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failures = results.filter((r) => r.status === "rejected");
      expect(failures).toHaveLength(1);
      expect(failures[0].reason).toBeInstanceOf(SyntheticCommerceRejected);
      expect(await quantity(f.tomatoLot)).toBe("1.000");
      expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(1);
      expect(await db.stockMovement.count({ where: { lotId: f.tomatoLot, type: "RESERVATION" } })).toBe(1);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      await Promise.allSettled(attempts);
      await blocker.end();
    }
  }, 20_000);

  it("replays the same confirmed intent without a second order or inventory deduction", async () => {
    const f = await fixture(); await runSyntheticWebsiteTool(web(f), set(f.tomato, 2));
    const p = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(p);
    const request = confirmInput(p);
    const results = await Promise.all([confirmSyntheticWebsite(web(f), request), confirmSyntheticWebsite(web(f), request)]);
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
    expect(results.filter((r) => r.replayed)).toHaveLength(1);
    expect(await quantity(f.tomatoLot)).toBe("8.000");
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(1);
    await expect(confirmSyntheticWebsite(web(f), { ...request, confirmationToken: token() })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await expect(confirmSyntheticWebsite(web(f), { ...request, idempotencyKey: key() })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await runSyntheticWhatsAppTool(wa(f), set(f.rice, 1));
    const otherCart = await runSyntheticWhatsAppTool(wa(f), preview()); expectPreview(otherCart);
    await expect(confirmSyntheticWhatsApp(wa(f), confirmInput(otherCart, request.idempotencyKey))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect(await quantity(f.tomatoLot)).toBe("8.000");
    expect(await quantity(f.riceLot)).toBe("8.000");
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(1);
  });

  it("rolls back a partial multi-item reservation after a concurrent stock change", async () => {
    const f = await fixture();
    const [firstProduct, secondProduct] = [f.tomato, f.rice].sort((a, b) => a.localeCompare(b));
    const firstLot = firstProduct === f.tomato ? f.tomatoLot : f.riceLot;
    const secondLot = secondProduct === f.tomato ? f.tomatoLot : f.riceLot;
    const firstQuantity = await quantity(firstLot);
    await runSyntheticWebsiteTool(web(f), set(firstProduct, 2, 0));
    await runSyntheticWebsiteTool(web(f), set(secondProduct, 2, 1));
    const p = await runSyntheticWebsiteTool(web(f), preview(2)); expectPreview(p);
    const blocker = new Client({ connectionString: URL.replace("?schema=public", ""), application_name: `syn_stock_change_${randomBytes(6).toString("hex")}` });
    blocker.on("error", () => {});
    let attempt: ReturnType<typeof confirmSyntheticWebsite> | undefined;
    try {
      await blocker.connect(); await blocker.query("BEGIN");
      const holderPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query('UPDATE public."StockLot" SET "quantityAvailable"=0 WHERE id=$1', [secondLot]);
      attempt = confirmSyntheticWebsite(web(f), confirmInput(p));
      void attempt.catch(() => {});
      await waitForBlockedBackend("jata_synthetic_dual_website", holderPid);
      // The first lot is already held by checkout while it waits for the
      // changed second lot; failure must roll back that first reservation.
      await expect(c.query('SELECT id FROM public."StockLot" WHERE id=$1 FOR UPDATE NOWAIT', [firstLot])).rejects.toMatchObject({ code: "55P03" });
      await blocker.query("COMMIT");
      await expect(attempt).rejects.toBeInstanceOf(SyntheticCommerceRejected);
      expect(await quantity(firstLot)).toBe(firstQuantity);
      expect(await quantity(secondLot)).toBe("0.000");
      expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(0);
      expect(await db.stockMovement.count({ where: { lotId: { in: [firstLot, secondLot] } } })).toBe(0);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      if (attempt) await Promise.allSettled([attempt]);
      await blocker.end();
    }
  }, 20_000);

  it("uses earliest-expiring eligible lots first in the synthetic reservation", async () => {
    const f = await fixture(2); const early = id("lot");
    try {
      await db.stockLot.create({ data: { id: early, productId: f.tomato, locationId: f.location, lotCode: `SYN-${early}`,
        quantityReceived: "1.5", quantityAvailable: "1.5", status: "AVAILABLE", expiryAt: new Date(Date.now() + 86_400_000) } });
      await runSyntheticWebsiteTool(web(f), set(f.tomato, 3));
      const p = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(p);
      await confirmSyntheticWebsite(web(f), confirmInput(p));
      expect(await quantity(early)).toBe("0.000");
      expect(await quantity(f.tomatoLot)).toBe("0.500");
      const movements = await db.stockMovement.findMany({ where: { lotId: { in: [early, f.tomatoLot] }, type: "RESERVATION" } });
      expect(movements).toHaveLength(2);
      expect(movements.map((movement) => movement.quantity.toString())).toEqual(["1.5", "1.5"]);
    } finally {
      await db.stockMovement.deleteMany({ where: { lotId: early } });
      await db.stockLot.deleteMany({ where: { id: early } });
    }
  });

  it("refuses stale prices, stale cart versions, unconfirmed checkout and forged money fields", async () => {
    const f = await fixture();
    await expect(runSyntheticWebsiteTool(web(f), { ...set(f.tomato, 2), arguments: { productId: f.tomato, quantity: 2, expectedVersion: 0, price: 1 } })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await runSyntheticWebsiteTool(web(f), set(f.tomato, 2));
    await expect(runSyntheticWebsiteTool(web(f), set(f.tomato, 3, 0))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    const p = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(p);
    await expect(confirmSyntheticWebsite(web(f), { ...confirmInput(p), explicitCustomerConfirmation: false } as never)).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await runSyntheticWebsiteTool(web(f), set(f.tomato, 3, 1));
    await expect(confirmSyntheticWebsite(web(f), confirmInput(p))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    const current = await runSyntheticWebsiteTool(web(f), preview(2)); expectPreview(current);
    await db.productPrice.update({ where: { id: f.tomatoPrice }, data: { unitPrice: "150.00" } });
    await expect(confirmSyntheticWebsite(web(f), confirmInput(current))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect(await quantity(f.tomatoLot)).toBe("10.000");
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(0);
  });

  it("refuses ambiguous overlapping standard prices instead of inventing a price", async () => {
    const f = await fixture();
    await db.productPrice.create({ data: { id: id("price"), productId: f.tomato, unitPrice: "110.00", currency: "KES", minimumQty: 1, isActive: true } });
    const found = await runSyntheticWebsiteTool(web(f), { name: "search_products", arguments: { query: "tomatoes" } });
    expect(found).toEqual({ type: "products", items: [] });
    await expect(runSyntheticWebsiteTool(web(f), set(f.tomato, 1))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect(await quantity(f.tomatoLot)).toBe("10.000");
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(0);
  });

  it("refuses an expired confirmation or stock changed after checkout preparation", async () => {
    const f = await fixture();
    await runSyntheticWebsiteTool(web(f), set(f.tomato, 2));
    const expired = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(expired);
    await c.query("UPDATE dual_commerce_demo.confirmation SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [digest(expired.confirmationToken)]);
    await expect(confirmSyntheticWebsite(web(f), confirmInput(expired))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    const fresh = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(fresh);
    await db.stockLot.update({ where: { id: f.tomatoLot }, data: { quantityAvailable: 1 } });
    await expect(confirmSyntheticWebsite(web(f), confirmInput(fresh))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect(await quantity(f.tomatoLot)).toBe("1.000");
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(0);
    expect(await db.stockMovement.count({ where: { lotId: f.tomatoLot } })).toBe(0);
    await db.stockLot.update({ where: { id: f.tomatoLot }, data: { quantityAvailable: "0.5" } });
    const fractional = await runSyntheticWebsiteTool(web(f), { name: "search_products", arguments: { query: "tomato" } });
    expect(fractional.type === "products" && fractional.items[0].available).toBe(false);
  });

  it("enforces synthetic session, channel, tenant, membership and order scope", async () => {
    const a = await fixture(), b = await fixture();
    await expect(runSyntheticWebsiteTool({ token: "0".repeat(64), cartId: a.webCart }, { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await expect(runSyntheticWhatsAppTool({ token: a.webToken, cartId: a.webCart }, { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await expect(runSyntheticWebsiteTool({ token: a.webToken, cartId: b.webCart }, { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await c.query("UPDATE dual_commerce_demo.session SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [digest(a.waToken)]);
    await expect(runSyntheticWhatsAppTool(wa(a), { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await expect(runSyntheticWebsiteTool(web(a), set(b.tomato, 1))).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await runSyntheticWebsiteTool(web(b), set(b.tomato, 1));
    const p = await runSyntheticWebsiteTool(web(b), preview()); expectPreview(p);
    const order = await confirmSyntheticWebsite(web(b), confirmInput(p));
    await expect(runSyntheticWebsiteTool(web(a), { name: "lookup_order", arguments: { orderId: order.orderId } })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await c.query("UPDATE dual_commerce_demo.membership SET active=false WHERE tenant_id=$1", [a.tenant]);
    await expect(runSyntheticWebsiteTool(web(a), { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect((await runSyntheticWebsiteTool(web(b), { name: "lookup_order", arguments: { orderId: order.orderId } })).type).toBe("order");
  });

  it("serializes synthetic session revocation with an already authorized cart operation", async () => {
    const f = await fixture(); const suffix = randomBytes(6).toString("hex");
    const blocker = new Client({ connectionString: URL.replace("?schema=public", ""), application_name: `syn_price_hold_${suffix}` });
    const revoker = new Client({ connectionString: URL.replace("?schema=public", ""), application_name: `syn_revoke_${suffix}` });
    blocker.on("error", () => {}); revoker.on("error", () => {});
    let operation: Promise<SyntheticToolResult> | undefined;
    let revoke: Promise<unknown> | undefined;
    try {
      await Promise.all([blocker.connect(), revoker.connect()]);
      await blocker.query("BEGIN");
      const holderPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query('SELECT id FROM public."ProductPrice" WHERE id=$1 FOR UPDATE', [f.tomatoPrice]);
      operation = runSyntheticWebsiteTool(web(f), set(f.tomato, 1));
      void operation.catch(() => {});
      const blockedOperation = await waitForBlockedBackend("jata_synthetic_dual_website", holderPid);
      revoke = revoker.query("UPDATE dual_commerce_demo.session SET revoked=true WHERE token_hash=$1", [digest(f.webToken)]);
      void revoke.catch(() => {});
      await waitForBlockedBackend(`syn_revoke_${suffix}`, blockedOperation.pid);
      await blocker.query("COMMIT");
      expect((await operation).type).toBe("cart");
      await revoke;
      await expect(runSyntheticWebsiteTool(web(f), { name: "read_cart", arguments: {} })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      await Promise.allSettled([...(operation ? [operation] : []), ...(revoke ? [revoke] : [])]);
      await Promise.all([blocker.end(), revoker.end()]);
    }
  }, 15_000);

  it("rolls back order, reservation, payment and idempotency if the audit append fails", async () => {
    const f = await fixture(); await runSyntheticWebsiteTool(web(f), set(f.tomato, 2));
    const p = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(p);
    const request = confirmInput(p); const trigger = `syn_audit_${randomBytes(8).toString("hex")}`;
    await c.query("CREATE OR REPLACE FUNCTION dual_commerce_demo.reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$");
    await c.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON public."AuditEvent" FOR EACH ROW WHEN (NEW."entityId" = '${f.tenant}') EXECUTE FUNCTION dual_commerce_demo.reject_audit()`);
    try {
      await expect(confirmSyntheticWebsite(web(f), request)).rejects.toThrow("synthetic audit failure");
      expect(await quantity(f.tomatoLot)).toBe("10.000");
      expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(0);
      expect(await db.stockMovement.count({ where: { lotId: f.tomatoLot } })).toBe(0);
      expect(await db.idempotencyRecord.count({ where: { scope: `synthetic.commerce.order.${f.tenant}` } })).toBe(0);
    } finally { await c.query(`DROP TRIGGER ${trigger} ON public."AuditEvent"`); }
    expect(await confirmSyntheticWebsite(web(f), request)).toMatchObject({ status: "AWAITING_PAYMENT", paymentStatus: "PENDING" });
  });

  it("refuses a tampered synthetic payment or order rather than claiming it was paid", async () => {
    const f = await fixture();
    await runSyntheticWebsiteTool(web(f), set(f.tomato, 1));
    const previewed = await runSyntheticWebsiteTool(web(f), preview()); expectPreview(previewed);
    const request = confirmInput(previewed);
    const order = await confirmSyntheticWebsite(web(f), request);
    const payment = await db.payment.findFirstOrThrow({ where: { orderId: order.orderId, provider: "SYNTHETIC_NO_PROVIDER" } });
    const lookup = () => runSyntheticWebsiteTool(web(f), { name: "lookup_order", arguments: { orderId: order.orderId } });
    await db.payment.update({ where: { id: payment.id }, data: { status: "SUCCEEDED" } });
    await expect(lookup()).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await expect(confirmSyntheticWebsite(web(f), request)).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await db.payment.update({ where: { id: payment.id }, data: { status: "PENDING", verifiedAt: new Date() } });
    await expect(lookup()).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await db.payment.update({ where: { id: payment.id }, data: { verifiedAt: null, amount: "1.00" } });
    await expect(lookup()).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await db.payment.update({ where: { id: payment.id }, data: { amount: "125.00", currency: "USD" } });
    await expect(lookup()).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    await db.payment.update({ where: { id: payment.id }, data: { currency: "KES" } });
    await db.customerOrder.update({ where: { id: order.orderId }, data: { status: "PAID" } });
    await expect(lookup()).rejects.toBeInstanceOf(SyntheticCommerceRejected);
  });

  it("records a synthetic handoff and refuses assistant payment assertions", async () => {
    const f = await fixture();
    const handoff = await runSyntheticWhatsAppTool(wa(f), { name: "request_human", arguments: { reason: "COMPLAINT" } });
    expect(handoff.type).toBe("handoff");
    expect((await c.query("SELECT count(*)::int AS n FROM dual_commerce_demo.handoff WHERE tenant_id=$1", [f.tenant])).rows[0].n).toBe(1);
    await expect(runSyntheticWhatsAppTool(wa(f), { name: "mark_paid", arguments: { orderId: "fake" } })).rejects.toBeInstanceOf(SyntheticCommerceRejected);
    expect(await db.customerOrder.count({ where: { buyerId: f.buyer } })).toBe(0);
  });
});
