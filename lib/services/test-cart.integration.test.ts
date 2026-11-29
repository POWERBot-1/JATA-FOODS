import { randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeTestCart, readTestCart, TestCartRejected } from "./test-cart";

const url = "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test";
const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === appUrl && process.env.TEST_CART_DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Dedicated test cart database is required in CI");
const saved = { ...process.env }, client = new Client({ connectionString: url });
const hex = () => randomBytes(16).toString("hex");
const tenants: string[] = [];
const key = () => hex();
async function fixture() {
  const tenant = `tenant_${hex()}`, buyer = `buyer_${hex()}`, actor = `principal_${hex()}`, cartId = `cart_${hex()}`;
  const token = randomBytes(32).toString("hex"), productId = `product_${hex()}`, location = `location_${hex()}`;
  tenants.push(tenant);
  await client.query("INSERT INTO test_cart.tenant VALUES ($1,$2)", [tenant, buyer]);
  await client.query("INSERT INTO test_cart.grant VALUES ($1,$2,$3,true)", [tenant, buyer, actor]);
  await client.query("INSERT INTO test_cart.session (token_hash,tenant_id,buyer_id,principal_id,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), tenant, buyer, actor]);
  await client.query("INSERT INTO test_cart.cart (tenant_id,buyer_id,cart_id) VALUES ($1,$2,$3)", [tenant, buyer, cartId]);
  await client.query("INSERT INTO test_cart.product VALUES ($1,$2,$3,'Synthetic tomatoes','kg','tomato',true,12345,2,now()-interval '1 day',null)", [tenant, buyer, productId]);
  await client.query("INSERT INTO test_cart.location VALUES ($1,$2,$3,true)", [tenant, buyer, location]);
  await client.query("INSERT INTO test_cart.stock VALUES ($1,$2,$3,$4,10,null)", [tenant, buyer, productId, location]);
  return { tenant, buyer, actor, cartId, token, productId, location };
}
const context = (f: Awaited<ReturnType<typeof fixture>>) => ({ token: f.token, cartId: f.cartId });
const set = (productId: string, quantity: number, expectedVersion: number, k = key()) => ({ action: "SET" as const, productId, quantity, expectedVersion, key: k });
const check = (expectedVersion: number, k = key()) => ({ action: "CHECK" as const, expectedVersion, key: k });

describe.skipIf(!enabled)("disposable PostgreSQL authenticated test cart", () => {
  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", ENABLE_DISPOSABLE_TEST_CART: "true" });
    await client.connect();
    const target = await client.query("SELECT current_database() AS db,current_user AS username");
    if (target.rows[0]?.db !== "jata_cart_test" || target.rows[0]?.username !== "cart_ci") throw new Error("Not the disposable cart target");
    await client.query(await readFile("scripts/ci/test-cart-fixture.sql", "utf8"));
  });
  afterAll(async () => {
    for (const table of ["audit", "operation", "item", "cart", "stock", "location", "product", "session", "grant", "tenant"]) {
      await client.query(`DELETE FROM test_cart.${table} WHERE tenant_id=ANY($1)`, [tenants]);
    }
    await client.end();
    for (const name of ["NODE_ENV", "JATA_FOODS_ENV", "ENABLE_DISPOSABLE_TEST_CART", "DATABASE_URL", "TEST_CART_DATABASE_URL"]) {
      if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] });
    }
  });
  it("authenticates a scoped session and rejects cross-tenant cart, product and revoked access", async () => {
    const a = await fixture(), b = await fixture();
    await expect(readTestCart({ token: a.token, cartId: b.cartId })).rejects.toBeInstanceOf(TestCartRejected);
    await expect(changeTestCart(context(a), set(b.productId, 2, 0))).rejects.toBeInstanceOf(TestCartRejected);
    await expect(readTestCart({ token: "a".repeat(64), cartId: a.cartId })).rejects.toBeInstanceOf(TestCartRejected);
    await client.query("UPDATE test_cart.grant SET active=false WHERE tenant_id=$1", [a.tenant]);
    await expect(readTestCart(context(a))).rejects.toBeInstanceOf(TestCartRejected);
    expect((await readTestCart(context(b))).items).toHaveLength(0);
    await expect(client.query("INSERT INTO test_cart.item VALUES ($1,$2,$3,$4,2,12345)", [a.tenant, a.buyer, a.cartId, b.productId])).rejects.toMatchObject({ code: "23503" });
  });
  it("uses only current server price, enforces version/minimum and revalidates price, expiry and location", async () => {
    const f = await fixture();
    await expect(changeTestCart(context(f), { ...set(f.productId, 2, 0), price: 1 } as ReturnType<typeof set>)).rejects.toBeInstanceOf(TestCartRejected);
    await expect(changeTestCart(context(f), set(f.productId, 1, 0))).rejects.toBeInstanceOf(TestCartRejected);
    const result = await changeTestCart(context(f), set(f.productId, 2, 0));
    expect(result).toMatchObject({ version: 1, subtotalMinor: 24690, ready: true });
    await expect(changeTestCart(context(f), set(f.productId, 3, 0))).rejects.toBeInstanceOf(TestCartRejected);
    await client.query("UPDATE test_cart.product SET price_minor=15000 WHERE product_id=$1", [f.productId]);
    expect((await readTestCart(context(f))).items[0].issue).toMatch(/Price changed/);
    await expect(changeTestCart(context(f), check(1))).rejects.toBeInstanceOf(TestCartRejected);
    expect((await changeTestCart(context(f), set(f.productId, 2, 1))).subtotalMinor).toBe(30000);
    await client.query("UPDATE test_cart.stock SET expires_at=now()-interval '1 second' WHERE product_id=$1", [f.productId]);
    await expect(changeTestCart(context(f), check(2))).rejects.toBeInstanceOf(TestCartRejected);
    await client.query("UPDATE test_cart.stock SET expires_at=null WHERE product_id=$1", [f.productId]);
    await client.query("UPDATE test_cart.location SET active=false WHERE location_id=$1", [f.location]);
    await expect(changeTestCart(context(f), check(2))).rejects.toBeInstanceOf(TestCartRejected);
    await expect(changeTestCart(context(f), set(f.productId, 3, 2))).rejects.toBeInstanceOf(TestCartRejected);
    expect((await changeTestCart(context(f), set(f.productId, 0, 2))).items).toHaveLength(0);
  });
  it("serializes concurrent replay, rejects conflicting reuse and never creates an order or reservation", async () => {
    const f = await fixture(), req = set(f.productId, 2, 0);
    const results = await Promise.allSettled([changeTestCart(context(f), req), changeTestCart(context(f), req)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect((await readTestCart(context(f))).version).toBe(1);
    await expect(changeTestCart(context(f), { ...req, quantity: 3 })).rejects.toBeInstanceOf(TestCartRejected);
    const checkRequest = check(1);
    const checked = await changeTestCart(context(f), checkRequest);
    expect(checked.ready).toBe(true);
    await expect(changeTestCart(context(f), checkRequest)).rejects.toBeInstanceOf(TestCartRejected);
    expect((await client.query("SELECT quantity FROM test_cart.stock WHERE product_id=$1", [f.productId])).rows[0].quantity).toBe(10);
    expect((await client.query("SELECT count(*)::int AS n FROM test_cart.audit WHERE cart_id=$1", [f.cartId])).rows[0].n).toBe(2);
    expect((await client.query("SELECT to_regclass('test_cart.orders') AS orders")).rows[0].orders).toBeNull();
  });
  it("rolls back cart and idempotency writes when audit fails", async () => {
    const f = await fixture(), req = set(f.productId, 2, 0);
    await client.query("CREATE OR REPLACE FUNCTION test_cart.reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit outage'; END $$");
    await client.query(`CREATE TRIGGER test_cart_audit_failure BEFORE INSERT ON test_cart.audit FOR EACH ROW WHEN (NEW.cart_id = '${f.cartId}') EXECUTE FUNCTION test_cart.reject_audit()`);
    try {
      await expect(changeTestCart(context(f), req)).rejects.toThrow("test audit outage");
      expect((await readTestCart(context(f))).version).toBe(0);
      expect((await readTestCart(context(f))).items).toHaveLength(0);
      expect((await client.query("SELECT count(*)::int AS n FROM test_cart.operation WHERE cart_id=$1", [f.cartId])).rows[0].n).toBe(0);
    } finally { await client.query("DROP TRIGGER test_cart_audit_failure ON test_cart.audit"); }
    expect((await changeTestCart(context(f), req)).version).toBe(1);
  });
  it("retries bounded serialization aborts and leaves no partial changes when conflicts persist", async () => {
    const f = await fixture(), req = set(f.productId, 2, 0);
    await client.query("CREATE OR REPLACE FUNCTION test_cart.conflict_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced serialization' USING ERRCODE = '40001'; END $$");
    await client.query(`CREATE TRIGGER test_cart_conflict BEFORE INSERT ON test_cart.audit FOR EACH ROW WHEN (NEW.cart_id = '${f.cartId}') EXECUTE FUNCTION test_cart.conflict_audit()`);
    try {
      await expect(changeTestCart(context(f), req)).rejects.toMatchObject({ code: "40001" });
      expect((await readTestCart(context(f))).version).toBe(0);
      expect((await readTestCart(context(f))).items).toHaveLength(0);
      expect((await client.query("SELECT count(*)::int AS n FROM test_cart.operation WHERE cart_id=$1", [f.cartId])).rows[0].n).toBe(0);
    } finally { await client.query("DROP TRIGGER test_cart_conflict ON test_cart.audit"); }
    expect((await changeTestCart(context(f), req)).version).toBe(1);
  });
  it("rejects check after a concurrent stock change even if an earlier cart mutation serialized first", async () => {
    const f = await fixture();
    const outcomes = await Promise.allSettled([
      changeTestCart(context(f), set(f.productId, 2, 0)),
      client.query("UPDATE test_cart.stock SET quantity=0 WHERE product_id=$1", [f.productId]),
    ]);
    expect(outcomes[1].status).toBe("fulfilled");
    const current = await readTestCart(context(f));
    expect(current.ready).toBe(false);
    await expect(changeTestCart(context(f), check(current.version))).rejects.toBeInstanceOf(TestCartRejected);
  });
});
