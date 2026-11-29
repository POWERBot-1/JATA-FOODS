import { Client } from "pg";

// Deliberately fixed; no caller-supplied client, URL, adapter, transport, phone or body.
// This is a CI fixture, not an HTTP service or a production messaging implementation.
const URL = "postgresql://synthetic_ci:synthetic_ci@127.0.0.1:5433/jata_notification_test";
const APP_TEST_URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
export class SyntheticNotificationRejected extends Error {
  constructor() { super("Synthetic notification rejected"); this.name = "SyntheticNotificationRejected"; }
}
function reject(): never { throw new SyntheticNotificationRejected(); }
function gate() {
  if (process.env.NODE_ENV !== "test" || process.env.JATA_FOODS_ENV !== "test" ||
      process.env.JATA_FOODS_INTEGRATION !== "1" || process.env.ENABLE_SYNTHETIC_NOTIFICATION_TEST !== "true" ||
      process.env.DATABASE_URL !== APP_TEST_URL || process.env.SYNTHETIC_NOTIFICATION_DATABASE_URL !== URL) reject();
}
type Input = { tenantId: string; recipientId: string; eventId: string; purpose: "PICK_UP" };
function validate(value: Input) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "eventId,purpose,recipientId,tenantId" ||
      typeof value.tenantId !== "string" || typeof value.recipientId !== "string" || typeof value.eventId !== "string" ||
      !/^tenant_[a-f0-9]{32}$/.test(value.tenantId) || !/^recipient_[a-f0-9]{32}$/.test(value.recipientId) ||
      !/^event_[a-f0-9]{32}$/.test(value.eventId) || value.purpose !== "PICK_UP") reject();
}

/** Records only a synthetic intent and its matching audit; never sends a message. */
export async function recordSyntheticNotification(input: Input): Promise<{ id: string; replayed: boolean }> {
  gate();
  validate(input);
  const client = new Client({ connectionString: URL, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    const target = await client.query("SELECT current_database() AS db, current_user AS username");
    if (target.rows[0]?.db !== "jata_notification_test" || target.rows[0]?.username !== "synthetic_ci") reject();
    await client.query("BEGIN");
    try {
      const recipient = await client.query("SELECT active, consented FROM synthetic_notification_test.recipient WHERE tenant_id = $1 AND recipient_id = $2 FOR SHARE", [input.tenantId, input.recipientId]);
      if (recipient.rowCount !== 1 || !recipient.rows[0].active || !recipient.rows[0].consented) reject();
      const result = await client.query(`INSERT INTO synthetic_notification_test.intent (tenant_id, event_id, recipient_id, purpose)
        VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, event_id) DO NOTHING RETURNING id::text AS id`,
      [input.tenantId, input.eventId, input.recipientId, input.purpose]);
      let id: string;
      let replayed = false;
      if (result.rowCount === 1) {
        id = result.rows[0].id;
        await client.query(`INSERT INTO synthetic_notification_test.audit (intent_id, tenant_id, event_id, recipient_id, purpose, action)
          VALUES ($1, $2, $3, $4, $5, 'SYNTHETIC_INTENT_RECORDED')`, [id, input.tenantId, input.eventId, input.recipientId, input.purpose]);
      } else {
        const previous = await client.query(`SELECT i.id::text AS id FROM synthetic_notification_test.intent i
          JOIN synthetic_notification_test.audit a ON a.intent_id = i.id AND a.tenant_id = i.tenant_id AND a.event_id = i.event_id
            AND a.recipient_id = i.recipient_id AND a.purpose = i.purpose AND a.action = 'SYNTHETIC_INTENT_RECORDED'
          WHERE i.tenant_id = $1 AND i.event_id = $2 AND i.recipient_id = $3 AND i.purpose = $4`,
        [input.tenantId, input.eventId, input.recipientId, input.purpose]);
        if (previous.rowCount !== 1) reject();
        id = previous.rows[0].id;
        replayed = true;
      }
      await client.query("COMMIT");
      return { id, replayed };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally { await client.end(); }
}
