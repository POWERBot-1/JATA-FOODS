import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BuyerIdentityLabDenied, probeBuyerIdentityLab } from "./buyer-identity-lab.test-support";
const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const adminUrl = "postgresql://cart_ci:cart_ci@127.0.0.1:5434/jata_cart_test";
const runtimeUrl = "postgresql://buyer_identity_lab_runtime:buyer_identity_ci@127.0.0.1:5434/jata_cart_test";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === appUrl && process.env.TEST_CART_DATABASE_URL === adminUrl && process.env.BUYER_IDENTITY_LAB_DATABASE_URL === runtimeUrl;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable buyer identity database is required in CI");
const admin = new Client({ connectionString: adminUrl });
const saved = { ...process.env }, fixtures: Array<{tenant:string; principal:string}> = [];
const hex = () => randomBytes(16).toString("hex");
async function fixture() {
  const tenant = `tenant_${hex()}`, buyer = `buyer_${hex()}`, principal = `principal_${hex()}`, token = randomBytes(32).toString("hex");
  fixtures.push({ tenant, principal });
  await admin.query("INSERT INTO buyer_identity_lab.principal VALUES ($1,'ACTIVE',now()-interval '2 hours',now()-interval '1 hour',null)", [principal]);
  await admin.query("INSERT INTO buyer_identity_lab.tenant VALUES ($1,true)", [tenant]);
  await admin.query("INSERT INTO buyer_identity_lab.buyer VALUES ($1,$2,true)", [tenant,buyer]);
  await admin.query("INSERT INTO buyer_identity_lab.membership VALUES ($1,$2,$3,'ACTIVE',now()-interval '2 hours',now()-interval '1 hour',now()+interval '1 hour',null,0,true)", [tenant,buyer,principal]);
  await admin.query("INSERT INTO buyer_identity_lab.session VALUES ($1,$2,$3,$4,now()-interval '1 minute',now()+interval '1 hour',null)", [createHash("sha256").update(token).digest("hex"),tenant,buyer,principal]);
  await admin.query("INSERT INTO buyer_identity_lab.protected_record VALUES ($1,$2,$3,'synthetic')", [tenant,buyer,`record_${hex()}`]);
  return { tenant,buyer,principal,token };
}
async function runtime(token?: string) {
  const c = new Client({ connectionString: runtimeUrl }); await c.connect(); await c.query("BEGIN");
  if (token) await c.query("SELECT set_config('buyer_identity_lab.token',$1,true)", [token]);
  return c;
}
async function count(table: "operation" | "audit", tenant: string) {
  return (await admin.query(`SELECT count(*)::int AS n FROM buyer_identity_lab.${table} WHERE tenant_id=$1`, [tenant])).rows[0].n;
}
async function blocked(pid: number) {
  for (let i=0; i<100; i++) {
    if ((await admin.query("SELECT cardinality(pg_blocking_pids($1)) AS n", [pid])).rows[0].n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Expected database lock wait did not occur");
}

describe.skipIf(!enabled)("disposable buyer identity authorization lab", () => {
  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", ENABLE_BUYER_IDENTITY_LAB: "true" });
    await admin.connect(); const db = await admin.query("SELECT current_database() AS db,current_user AS username");
    if (db.rows[0]?.db !== "jata_cart_test" || db.rows[0]?.username !== "cart_ci") throw new Error("Not the disposable fixture target");
    await admin.query(await readFile("scripts/ci/buyer-identity-lab.sql", "utf8"));
  });
  afterAll(async () => {
    const tenants = fixtures.map((f) => f.tenant), principals = fixtures.map((f) => f.principal);
    for (const table of ["audit","operation","assignment","delivery","customer_order","protected_record","session","membership","buyer","tenant"]) {
      await admin.query(`DELETE FROM buyer_identity_lab.${table} WHERE ${table === "tenant" ? "id" : "tenant_id"}=ANY($1)`, [tenants]);
    }
    await admin.query("DELETE FROM buyer_identity_lab.principal WHERE id=ANY($1)", [principals]);
    await admin.end();
    for (const name of ["NODE_ENV","JATA_FOODS_ENV","ENABLE_BUYER_IDENTITY_LAB"]) {
      if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] });
    }
  });
  it("isolates cross-tenant reads at RLS and resists forged scope, principal and privilege escalation", async () => {
    const a=await fixture(), b=await fixture();
    // A second buyer under the same tenant is not part of the first session.
    const buyer2=`buyer_${hex()}`, principal2=`principal_${hex()}`, token2=randomBytes(32).toString("hex");
    fixtures.push({ tenant:a.tenant, principal:principal2 });
    await admin.query("INSERT INTO buyer_identity_lab.principal VALUES ($1,'ACTIVE',now()-interval '2 hours',now()-interval '1 hour',null)", [principal2]);
    await admin.query("INSERT INTO buyer_identity_lab.buyer VALUES ($1,$2,true)",[a.tenant,buyer2]);
    await admin.query("INSERT INTO buyer_identity_lab.membership VALUES ($1,$2,$3,'ACTIVE',now()-interval '2 hours',now()-interval '1 hour',now()+interval '1 hour',null,0,true)",[a.tenant,buyer2,principal2]);
    await admin.query("INSERT INTO buyer_identity_lab.session VALUES ($1,$2,$3,$4,now()-interval '1 minute',now()+interval '1 hour',null)",[createHash("sha256").update(token2).digest("hex"),a.tenant,buyer2,principal2]);
    await admin.query("INSERT INTO buyer_identity_lab.protected_record VALUES ($1,$2,$3,'synthetic')",[a.tenant,buyer2,`record_${hex()}`]);
    const c=await runtime(a.token);
    try {
      await c.query("SELECT set_config('buyer_identity_lab.tenant_id',$1,true),set_config('buyer_identity_lab.principal_id',$2,true)",[b.tenant,b.principal]);
      const rows=await c.query("SELECT tenant_id,buyer_id FROM buyer_identity_lab.protected_record");
      expect(rows.rows).toEqual([{ tenant_id:a.tenant,buyer_id:a.buyer }]);
      expect((await c.query("SELECT * FROM buyer_identity_lab.protected_record WHERE tenant_id=$1",[b.tenant])).rowCount).toBe(0);
      await expect(c.query("SELECT * FROM buyer_identity_lab.session")).rejects.toMatchObject({code:"42501"});
    } finally { await c.query("ROLLBACK"); await c.end(); }
    const missing=await runtime();
    try { expect((await missing.query("SELECT * FROM buyer_identity_lab.protected_record")).rowCount).toBe(0); }
    finally { await missing.query("ROLLBACK"); await missing.end(); }
    for (const sql of ["SET ROLE cart_ci", "UPDATE buyer_identity_lab.membership SET status='ACTIVE'", "INSERT INTO buyer_identity_lab.audit VALUES ('x','x','x','x','TEST_PROBE')"]) {
      const r=await runtime(a.token);
      try { await expect(r.query(sql)).rejects.toMatchObject({code:"42501"}); }
      finally { await r.query("ROLLBACK"); await r.end(); }
    }
    await expect(probeBuyerIdentityLab({ token:"f".repeat(64), key:hex(), expectedVersion:0 })).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
    await expect(admin.query("UPDATE buyer_identity_lab.principal SET id=$2 WHERE id=$1",[a.principal,`principal_${hex()}`])).rejects.toThrow("immutable principal id");
    await expect(admin.query("UPDATE buyer_identity_lab.session SET buyer_id=$2 WHERE tenant_id=$1",[a.tenant,b.buyer])).rejects.toMatchObject({code:"23503"});
  });
  it("enforces scoped delivery to order joins and foreign keys under a restricted runtime role", async () => {
    const a=await fixture(), b=await fixture();
    const insert = async (f: typeof a) => {
      const order=`order_${hex()}`, delivery=`delivery_${hex()}`, assignment=`assignment_${hex()}`;
      await admin.query("INSERT INTO buyer_identity_lab.customer_order VALUES ($1,$2,$3)",[f.tenant,f.buyer,order]);
      await admin.query("INSERT INTO buyer_identity_lab.delivery VALUES ($1,$2,$3,$4)",[f.tenant,f.buyer,delivery,order]);
      await admin.query("INSERT INTO buyer_identity_lab.assignment VALUES ($1,$2,$3,$4)",[f.tenant,f.buyer,assignment,delivery]);
      return { order, delivery, assignment };
    };
    const own=await insert(a), other=await insert(b);
    const c=await runtime(a.token);
    try {
      const query=`SELECT d.id AS delivery_id,o.id AS order_id,a.id AS assignment_id
        FROM buyer_identity_lab.delivery d JOIN buyer_identity_lab.customer_order o
          ON o.tenant_id=d.tenant_id AND o.buyer_id=d.buyer_id AND o.id=d.order_id
        JOIN buyer_identity_lab.assignment a ON a.tenant_id=d.tenant_id AND a.buyer_id=d.buyer_id AND a.delivery_id=d.id`;
      expect((await c.query(query)).rows).toEqual([{delivery_id:own.delivery,order_id:own.order,assignment_id:own.assignment}]);
      expect((await c.query(`${query} WHERE d.id=$1`,[other.delivery])).rowCount).toBe(0);
      await expect(c.query("UPDATE buyer_identity_lab.delivery SET order_id=$1 WHERE id=$2",[other.order,own.delivery])).rejects.toMatchObject({code:"42501"});
    } finally { await c.query("ROLLBACK"); await c.end(); }
    await expect(admin.query("INSERT INTO buyer_identity_lab.delivery VALUES ($1,$2,$3,$4)",[a.tenant,a.buyer,`delivery_${hex()}`,other.order])).rejects.toMatchObject({code:"23503"});
  });
  it("fails closed on expired, revoked, pending, suspended, unapproved or inconsistent authority", async () => {
    const f=await fixture(), request=() => ({ token:f.token,key:hex(),expectedVersion:0 });
    const cases: Array<[string,string]> = [
      ["UPDATE buyer_identity_lab.session SET revoked_at=now() WHERE tenant_id=$1", "UPDATE buyer_identity_lab.session SET revoked_at=null WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.session SET expires_at=now()-interval '1 second' WHERE tenant_id=$1", "UPDATE buyer_identity_lab.session SET expires_at=now()+interval '1 hour' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.session SET issued_at=now()+interval '1 hour' WHERE tenant_id=$1", "UPDATE buyer_identity_lab.session SET issued_at=now()-interval '1 minute' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET status='PENDING' WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET status='ACTIVE' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET status='SUSPENDED' WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET status='ACTIVE' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET revoked_at=now() WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET revoked_at=null WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET approved_at=null WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET approved_at=now()-interval '1 hour' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET created_at=now()+interval '1 hour' WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET created_at=now()-interval '2 hours' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET expires_at=now()-interval '1 second' WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET expires_at=now()+interval '1 hour' WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.membership SET may_probe=false WHERE tenant_id=$1", "UPDATE buyer_identity_lab.membership SET may_probe=true WHERE tenant_id=$1"],
      ["UPDATE buyer_identity_lab.tenant SET active=false WHERE id=$1", "UPDATE buyer_identity_lab.tenant SET active=true WHERE id=$1"],
      ["UPDATE buyer_identity_lab.buyer SET active=false WHERE tenant_id=$1", "UPDATE buyer_identity_lab.buyer SET active=true WHERE tenant_id=$1"],
    ];
    for (const [disable, restore] of cases) {
      await admin.query(disable,[f.tenant]);
      await expect(probeBuyerIdentityLab(request())).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
      await admin.query(restore,[f.tenant]);
    }
    for (const status of ["PENDING","SUSPENDED","REVOKED"]) {
      await admin.query("UPDATE buyer_identity_lab.principal SET status=$2 WHERE id=$1",[f.principal,status]);
      await expect(probeBuyerIdentityLab(request())).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
    }
    await admin.query("UPDATE buyer_identity_lab.principal SET status='ACTIVE',created_at=now()+interval '1 hour' WHERE id=$1",[f.principal]);
    await expect(probeBuyerIdentityLab(request())).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
    await admin.query("UPDATE buyer_identity_lab.principal SET created_at=now()-interval '2 hours' WHERE id=$1",[f.principal]);
    expect(await count("operation",f.tenant)).toBe(0);
    expect(await count("audit",f.tenant)).toBe(0);
  });
  it("rejects duplicate operations, stale membership versions and replay of a revoked session", async () => {
    const f=await fixture(), req={token:f.token,key:hex(),expectedVersion:0};
    const outcomes = await Promise.allSettled([probeBuyerIdentityLab(req), probeBuyerIdentityLab(req)]);
    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((x) => x.status === "rejected" && x.reason instanceof BuyerIdentityLabDenied)).toHaveLength(1);
    await expect(probeBuyerIdentityLab(req)).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
    await admin.query("UPDATE buyer_identity_lab.membership SET version=version+1 WHERE tenant_id=$1",[f.tenant]);
    await expect(probeBuyerIdentityLab({ ...req,key:hex() })).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
    await probeBuyerIdentityLab({ ...req,key:hex(),expectedVersion:1 });
    await admin.query("UPDATE buyer_identity_lab.session SET revoked_at=now() WHERE tenant_id=$1",[f.tenant]);
    await expect(probeBuyerIdentityLab({ ...req,key:hex(),expectedVersion:1 })).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
    const revoked=await runtime(f.token);
    try { expect((await revoked.query("SELECT * FROM buyer_identity_lab.protected_record")).rowCount).toBe(0); }
    finally { await revoked.query("ROLLBACK"); await revoked.end(); }
    expect(await count("operation",f.tenant)).toBe(2); expect(await count("audit",f.tenant)).toBe(2);
  });
  it("rolls back the operation if audit insertion fails", async () => {
    const f=await fixture(), req={token:f.token,key:hex(),expectedVersion:0};
    await admin.query("CREATE OR REPLACE FUNCTION buyer_identity_lab.reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$");
    await admin.query(`CREATE TRIGGER buyer_lab_audit_failure BEFORE INSERT ON buyer_identity_lab.audit FOR EACH ROW WHEN (NEW.tenant_id = '${f.tenant}') EXECUTE FUNCTION buyer_identity_lab.reject_audit()`);
    try {
      await expect(probeBuyerIdentityLab(req)).rejects.toThrow("audit unavailable");
      expect(await count("operation",f.tenant)).toBe(0); expect(await count("audit",f.tenant)).toBe(0);
    } finally { await admin.query("DROP TRIGGER buyer_lab_audit_failure ON buyer_identity_lab.audit"); }
    await probeBuyerIdentityLab(req); expect(await count("audit",f.tenant)).toBe(1);
  });
  it("serializes a concurrent revocation before authorization and denies the waiting operation", async () => {
    const f=await fixture(), locker=new Client({connectionString:adminUrl}), c=await runtime(f.token);
    await locker.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("UPDATE buyer_identity_lab.membership SET status='REVOKED',revoked_at=now(),version=version+1 WHERE tenant_id=$1",[f.tenant]);
      const pid=(await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const pending=c.query("SELECT buyer_identity_lab.record_probe($1,0)",[hex()]);
      // Attach immediately: the denied query can reject before COMMIT resolves on a busy runner.
      // The original promise is still asserted below; this only prevents an unhandled rejection.
      void pending.catch(() => {});
      await blocked(pid); await locker.query("COMMIT");
      await expect(pending).rejects.toMatchObject({code:"P4031"});
      expect(await count("operation",f.tenant)).toBe(0); expect(await count("audit",f.tenant)).toBe(0);
    } finally { await c.query("ROLLBACK"); await c.end(); await locker.query("ROLLBACK"); await locker.end(); }
  });
  it("holds authorization locks until commit, then rejects the revoked session on later use", async () => {
    const f=await fixture(), c=await runtime(f.token), locker=new Client({connectionString:adminUrl}); await locker.connect();
    try {
      await c.query("SELECT buyer_identity_lab.record_probe($1,0)",[hex()]);
      const pid=(await locker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const pending=locker.query("UPDATE buyer_identity_lab.membership SET status='REVOKED',revoked_at=now(),version=version+1 WHERE tenant_id=$1",[f.tenant]);
      await blocked(pid); await c.query("COMMIT"); await pending;
      await expect(probeBuyerIdentityLab({token:f.token,key:hex(),expectedVersion:1})).rejects.toBeInstanceOf(BuyerIdentityLabDenied);
      expect(await count("operation",f.tenant)).toBe(1); expect(await count("audit",f.tenant)).toBe(1);
    } finally { await c.query("ROLLBACK"); await c.end(); await locker.end(); }
  });
});
