import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recordSyntheticNotification, SyntheticNotificationRejected } from "./synthetic-notification.test-support";

const url = "postgresql://synthetic_ci:synthetic_ci@127.0.0.1:5433/jata_notification_test";
const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === appUrl && process.env.SYNTHETIC_NOTIFICATION_DATABASE_URL === url;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Dedicated disposable notification database is required in CI");
const saved = { ...process.env };
const hex = () => randomBytes(16).toString("hex");
const tenantId = `tenant_${hex()}`, otherTenant = `tenant_${hex()}`, recipientId = `recipient_${hex()}`;
const input = () => ({ tenantId, recipientId, eventId: `event_${hex()}`, purpose: "PICK_UP" as const });
const client = new Client({ connectionString: url });

describe.skipIf(!enabled)("isolated synthetic notification transaction on disposable PostgreSQL", () => {
  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", ENABLE_SYNTHETIC_NOTIFICATION_TEST: "true" });
    await client.connect();
    const target = await client.query("SELECT current_database() AS db, current_user AS username");
    if (target.rows[0]?.db !== "jata_notification_test" || target.rows[0]?.username !== "synthetic_ci") throw new Error("Not the disposable CI fixture target");
    await client.query(await readFile("scripts/ci/synthetic-notification-fixture.sql", "utf8"));
    await client.query("INSERT INTO synthetic_notification_test.recipient VALUES ($1,$2,true,true)", [tenantId, recipientId]);
  });
  afterAll(async () => {
    await client.query("DELETE FROM synthetic_notification_test.audit WHERE tenant_id = $1", [tenantId]);
    await client.query("DELETE FROM synthetic_notification_test.intent WHERE tenant_id = $1", [tenantId]);
    await client.query("DELETE FROM synthetic_notification_test.recipient WHERE tenant_id = $1", [tenantId]);
    await client.end();
    for (const name of ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_SYNTHETIC_NOTIFICATION_TEST", "DATABASE_URL", "SYNTHETIC_NOTIFICATION_DATABASE_URL"]) {
      if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] });
    }
  });
  it("serializes concurrent replay into one intent and matching audit with no provider call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const item = input();
      const results = await Promise.all(Array.from({ length: 8 }, () => recordSyntheticNotification(item)));
      expect(new Set(results.map((r) => r.id)).size).toBe(1);
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect((await client.query("SELECT count(*)::int AS n FROM synthetic_notification_test.intent WHERE tenant_id=$1 AND event_id=$2", [tenantId, item.eventId])).rows[0].n).toBe(1);
      expect((await client.query("SELECT count(*)::int AS n FROM synthetic_notification_test.audit WHERE tenant_id=$1 AND event_id=$2", [tenantId, item.eventId])).rows[0].n).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });
  it("rejects cross-tenant and invalid consent, injected clients, phones and replay with altered recipient", async () => {
    const item = input(), otherRecipient = `recipient_${hex()}`;
    await client.query("INSERT INTO synthetic_notification_test.recipient VALUES ($1,$2,true,true)", [tenantId, otherRecipient]);
    await expect(recordSyntheticNotification({ ...item, tenantId: otherTenant })).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    await expect(recordSyntheticNotification({ ...item, recipientId: "+254724317010" })).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    await expect(recordSyntheticNotification({ ...item, db: client } as typeof item)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    await recordSyntheticNotification(item);
    await expect(recordSyntheticNotification({ ...item, recipientId: otherRecipient })).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    await client.query("UPDATE synthetic_notification_test.recipient SET consented=false WHERE tenant_id=$1 AND recipient_id=$2", [tenantId, otherRecipient]);
    await expect(recordSyntheticNotification({ ...input(), recipientId: otherRecipient })).rejects.toBeInstanceOf(SyntheticNotificationRejected);
  });
  it("rolls back the intent when its audit insert fails", async () => {
    const item = input();
    await client.query(`CREATE OR REPLACE FUNCTION synthetic_notification_test.reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit outage'; END $$`);
    await client.query(`CREATE TRIGGER synthetic_test_audit_failure BEFORE INSERT ON synthetic_notification_test.audit FOR EACH ROW WHEN (NEW.event_id = '${item.eventId}') EXECUTE FUNCTION synthetic_notification_test.reject_audit()`);
    try {
      await expect(recordSyntheticNotification(item)).rejects.toThrow("synthetic audit outage");
      expect((await client.query("SELECT count(*)::int AS n FROM synthetic_notification_test.intent WHERE tenant_id=$1 AND event_id=$2", [tenantId, item.eventId])).rows[0].n).toBe(0);
    } finally { await client.query("DROP TRIGGER synthetic_test_audit_failure ON synthetic_notification_test.audit"); }
    expect((await recordSyntheticNotification(item)).replayed).toBe(false);
  });
  it("detects a missing or mismatched audit on replay", async () => {
    const item = input(); await recordSyntheticNotification(item);
    await client.query("UPDATE synthetic_notification_test.audit SET recipient_id=$1 WHERE tenant_id=$2 AND event_id=$3", [`recipient_${hex()}`, tenantId, item.eventId]);
    await expect(recordSyntheticNotification(item)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    await client.query("DELETE FROM synthetic_notification_test.audit WHERE tenant_id=$1 AND event_id=$2", [tenantId, item.eventId]);
    await expect(recordSyntheticNotification(item)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
  });
  it("denies production, development, wrong URL and disabled configuration before connecting", async () => {
    const item = input();
    try {
      for (const mode of ["production", "development", "", "staging"]) {
        Object.assign(process.env, { NODE_ENV: mode });
        await expect(recordSyntheticNotification(item)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
      }
      Object.assign(process.env, { NODE_ENV: "test", DATABASE_URL: "postgresql://production.invalid/app" });
      await expect(recordSyntheticNotification(item)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
      Object.assign(process.env, { DATABASE_URL: appUrl, ENABLE_SYNTHETIC_NOTIFICATION_TEST: "false" });
      await expect(recordSyntheticNotification(item)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    } finally { Object.assign(process.env, { NODE_ENV: "test", DATABASE_URL: appUrl, ENABLE_SYNTHETIC_NOTIFICATION_TEST: "true" }); }
  });
});
