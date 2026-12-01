import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InventoryLabDenied, readInventoryLab } from "./inventory-boundary.test-support";

const adminUrl = "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test";
const readerUrl = "postgresql://inventory_lab_reader:inventory_lab_ci@127.0.0.1:5434/jata_cart_test";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public" && process.env.TEST_CART_DATABASE_URL === adminUrl && process.env.INVENTORY_LAB_DATABASE_URL === readerUrl;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable inventory database is required in CI");
const admin = new Client({ connectionString: adminUrl });
const saved = { ...process.env }, tenants: string[] = [];
const hex = () => randomBytes(16).toString("hex");
async function fixture() {
  const tenant = `tenant_${hex()}`, buyer = `buyer_${hex()}`, principal = `principal_${hex()}`;
  const productId = `product_${hex()}`, location = `location_${hex()}`, token = randomBytes(32).toString("hex");
  tenants.push(tenant);
  await admin.query("INSERT INTO inventory_lab.membership VALUES ($1,$2,$3,true,now()+interval '1 hour')", [tenant, buyer, principal]);
  await admin.query("INSERT INTO inventory_lab.session VALUES ($1,$2,$3,$4,false,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), tenant, buyer, principal]);
  await admin.query("INSERT INTO inventory_lab.location VALUES ($1,$2,$3,true)", [tenant, buyer, location]);
  await admin.query("INSERT INTO inventory_lab.stock VALUES ($1,$2,$3,$4,10,null)", [tenant, buyer, productId, location]);
  return { tenant, buyer, principal, productId, location, token };
}
async function reader(token?: string) {
  const c = new Client({ connectionString: readerUrl }); await c.connect(); await c.query("BEGIN");
  if (token) await c.query("SELECT set_config('inventory_lab.token',$1,true)", [token]);
  return c;
}

describe.skipIf(!enabled)("disposable inventory service and PostgreSQL row security", () => {
  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", ENABLE_INVENTORY_BOUNDARY_LAB: "true" });
    await admin.connect();
    const target = await admin.query("SELECT current_database() AS db,current_user AS username");
    if (target.rows[0]?.db !== "jata_cart_test" || target.rows[0]?.username !== "cart_ci") throw new Error("Not disposable inventory target");
    await admin.query(await readFile("scripts/ci/inventory-boundary-fixture.sql", "utf8"));
  });
  afterAll(async () => {
    for (const table of ["stock", "location", "session", "membership"]) await admin.query(`DELETE FROM inventory_lab.${table} WHERE tenant_id=ANY($1)`, [tenants]);
    await admin.end();
    for (const name of ["NODE_ENV", "JATA_FOODS_ENV", "ENABLE_INVENTORY_BOUNDARY_LAB"]) {
      if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] });
    }
  });
  it("enforces tenant and buyer scope even when direct SQL omits its WHERE clause or forges scope variables", async () => {
    const a = await fixture(), b = await fixture();
    expect((await readInventoryLab({ token: a.token, productId: a.productId })).quantity).toBe(10);
    expect((await readInventoryLab({ token: a.token, productId: b.productId })).quantity).toBe(0);
    // A second buyer in the same tenant is also a distinct scope.
    const buyer2 = `buyer_${hex()}`, principal2 = `principal_${hex()}`, product2 = `product_${hex()}`, loc2 = `location_${hex()}`, token2 = randomBytes(32).toString("hex");
    await admin.query("INSERT INTO inventory_lab.membership VALUES ($1,$2,$3,true,now()+interval '1 hour')", [a.tenant, buyer2, principal2]);
    await admin.query("INSERT INTO inventory_lab.session VALUES ($1,$2,$3,$4,false,now()+interval '1 hour')", [createHash("sha256").update(token2).digest("hex"), a.tenant, buyer2, principal2]);
    await admin.query("INSERT INTO inventory_lab.location VALUES ($1,$2,$3,true)", [a.tenant, buyer2, loc2]);
    await admin.query("INSERT INTO inventory_lab.stock VALUES ($1,$2,$3,$4,20,null)", [a.tenant, buyer2, product2, loc2]);
    expect((await readInventoryLab({ token: a.token, productId: product2 })).quantity).toBe(0);
    expect((await readInventoryLab({ token: token2, productId: product2 })).quantity).toBe(20);
    const c = await reader(a.token);
    try {
      await c.query("SELECT set_config('inventory_lab.tenant_id',$1,true),set_config('inventory_lab.buyer_id',$2,true)", [b.tenant, b.buyer]);
      const rows = await c.query("SELECT tenant_id,buyer_id,product_id FROM inventory_lab.stock ORDER BY tenant_id");
      expect(rows.rows).toEqual([{ tenant_id: a.tenant, buyer_id: a.buyer, product_id: a.productId }]);
      expect((await c.query("SELECT * FROM inventory_lab.location WHERE tenant_id=$1", [b.tenant])).rowCount).toBe(0);
      await expect(c.query("SELECT * FROM inventory_lab.session")).rejects.toMatchObject({ code: "42501" });
    } finally { await c.query("ROLLBACK"); await c.end(); }
    const escalation = await reader(a.token);
    try { await expect(escalation.query("SET ROLE cart_ci")).rejects.toMatchObject({ code: "42501" }); }
    finally { await escalation.query("ROLLBACK"); await escalation.end(); }
    const reusable = await reader(a.token);
    try {
      await reusable.query("COMMIT");
      await reusable.query("BEGIN");
      expect((await reusable.query("SELECT * FROM inventory_lab.stock")).rowCount).toBe(0);
    } finally { await reusable.query("ROLLBACK"); await reusable.end(); }
    const noSession = await reader();
    try { expect((await noSession.query("SELECT * FROM inventory_lab.stock")).rowCount).toBe(0); }
    finally { await noSession.query("ROLLBACK"); await noSession.end(); }
    const writer = await reader(a.token);
    try { await expect(writer.query("UPDATE inventory_lab.stock SET quantity=999")).rejects.toMatchObject({ code: "42501" }); }
    finally { await writer.query("ROLLBACK"); await writer.end(); }
  });
  it("denies invalid, revoked, expired, and inconsistent session or membership", async () => {
    const f = await fixture();
    const input = { token: f.token, productId: f.productId };
    await expect(readInventoryLab({ ...input, token: "f".repeat(64) })).rejects.toBeInstanceOf(InventoryLabDenied);
    await admin.query("UPDATE inventory_lab.session SET revoked=true WHERE tenant_id=$1", [f.tenant]);
    await expect(readInventoryLab(input)).rejects.toBeInstanceOf(InventoryLabDenied);
    await admin.query("UPDATE inventory_lab.session SET revoked=false, expires_at=now()-interval '1 second' WHERE tenant_id=$1", [f.tenant]);
    await expect(readInventoryLab(input)).rejects.toBeInstanceOf(InventoryLabDenied);
    await admin.query("UPDATE inventory_lab.session SET expires_at=now()+interval '1 hour' WHERE tenant_id=$1", [f.tenant]);
    await admin.query("UPDATE inventory_lab.membership SET active=false WHERE tenant_id=$1", [f.tenant]);
    await expect(readInventoryLab(input)).rejects.toBeInstanceOf(InventoryLabDenied);
    const revokedReader = await reader(f.token);
    try { expect((await revokedReader.query("SELECT * FROM inventory_lab.stock")).rowCount).toBe(0); }
    finally { await revokedReader.query("ROLLBACK"); await revokedReader.end(); }
    await admin.query("UPDATE inventory_lab.membership SET active=true,expires_at=now()-interval '1 second' WHERE tenant_id=$1", [f.tenant]);
    await expect(readInventoryLab(input)).rejects.toBeInstanceOf(InventoryLabDenied);
    await expect(admin.query("UPDATE inventory_lab.session SET buyer_id=$2 WHERE tenant_id=$1", [f.tenant, `buyer_${hex()}`])).rejects.toMatchObject({ code: "23503" });
  });
  it("filters inactive locations and expired lots and observes later stock updates", async () => {
    const f = await fixture(), input = { token: f.token, productId: f.productId };
    await admin.query("UPDATE inventory_lab.location SET active=false WHERE tenant_id=$1", [f.tenant]);
    expect((await readInventoryLab(input)).quantity).toBe(0);
    await admin.query("UPDATE inventory_lab.location SET active=true WHERE tenant_id=$1", [f.tenant]);
    await admin.query("UPDATE inventory_lab.stock SET expires_at=now()-interval '1 second' WHERE tenant_id=$1", [f.tenant]);
    expect((await readInventoryLab(input)).quantity).toBe(0);
    await admin.query("UPDATE inventory_lab.stock SET quantity=3,expires_at=null WHERE tenant_id=$1", [f.tenant]);
    expect((await readInventoryLab(input)).quantity).toBe(3);
  });
  it("uses PostgreSQL snapshot semantics during a concurrent stock update", async () => {
    const f = await fixture(), c = await reader(f.token);
    try {
      expect((await c.query("SELECT quantity FROM inventory_lab.stock WHERE product_id=$1", [f.productId])).rows[0].quantity).toBe(10);
      await admin.query("UPDATE inventory_lab.stock SET quantity=1 WHERE tenant_id=$1", [f.tenant]);
      // Reader helper uses READ COMMITTED; the next statement must observe the committed update.
      expect((await c.query("SELECT quantity FROM inventory_lab.stock WHERE product_id=$1", [f.productId])).rows[0].quantity).toBe(1);
    } finally { await c.query("ROLLBACK"); await c.end(); }
    expect((await readInventoryLab({ token: f.token, productId: f.productId })).quantity).toBe(1);
  });
});
