import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordSyntheticNotification, SyntheticNotificationRejected } from "./synthetic-notification.test-support";

const names = ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_SYNTHETIC_NOTIFICATION_TEST", "DATABASE_URL", "SYNTHETIC_NOTIFICATION_DATABASE_URL"] as const;
const saved = { ...process.env };
const fixture = { tenantId: `tenant_${"a".repeat(32)}`, recipientId: `recipient_${"b".repeat(32)}`, eventId: `event_${"c".repeat(32)}`, purpose: "PICK_UP" as const };
const url = "postgresql://synthetic_ci:synthetic_ci@127.0.0.1:5433/jata_notification_test";
const appUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
function configure() { Object.assign(process.env, { NODE_ENV: "test", JATA_FOODS_ENV: "test", JATA_FOODS_INTEGRATION: "1", ENABLE_SYNTHETIC_NOTIFICATION_TEST: "true", DATABASE_URL: appUrl, SYNTHETIC_NOTIFICATION_DATABASE_URL: url }); }
afterEach(() => { vi.restoreAllMocks(); for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else Object.assign(process.env, { [name]: saved[name] }); } });

describe("synthetic notification denial before database connection", () => {
  it("denies anything other than the exact test-mode configuration", async () => {
    const connect = vi.spyOn(Client.prototype, "connect");
    for (const [key, value] of [["NODE_ENV", "production"], ["NODE_ENV", "development"], ["JATA_FOODS_ENV", "production"], ["JATA_FOODS_INTEGRATION", "0"], ["ENABLE_SYNTHETIC_NOTIFICATION_TEST", "false"], ["DATABASE_URL", "postgresql://prod.invalid/app"], ["SYNTHETIC_NOTIFICATION_DATABASE_URL", "postgresql://prod.invalid/app"]]) {
      configure(); Object.assign(process.env, { [key]: value });
      await expect(recordSyntheticNotification(fixture)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    }
    expect(connect).not.toHaveBeenCalled();
  });
  it("denies injected client, phone, free text, provider, and unknown purposes before connection", async () => {
    configure(); const connect = vi.spyOn(Client.prototype, "connect");
    const variants = [
      { ...fixture, db: {} }, { ...fixture, provider: {} }, { ...fixture, message: "hello" },
      { ...fixture, recipientId: "+254724317010" }, { ...fixture, eventId: "customer-order" }, { ...fixture, purpose: "SMS" },
    ];
    for (const value of variants) await expect(recordSyntheticNotification(value as typeof fixture)).rejects.toBeInstanceOf(SyntheticNotificationRejected);
    expect(connect).not.toHaveBeenCalled();
  });
});
