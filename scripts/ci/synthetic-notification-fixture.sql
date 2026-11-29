-- Disposable CI fixture only; not a production migration. No real customer data.
CREATE SCHEMA IF NOT EXISTS synthetic_notification_test;
CREATE TABLE IF NOT EXISTS synthetic_notification_test.recipient (
  tenant_id text NOT NULL,
  recipient_id text NOT NULL,
  active boolean NOT NULL,
  consented boolean NOT NULL,
  PRIMARY KEY (tenant_id, recipient_id)
);
CREATE TABLE IF NOT EXISTS synthetic_notification_test.intent (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL,
  event_id text NOT NULL,
  recipient_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose = 'PICK_UP'),
  UNIQUE (tenant_id, event_id),
  FOREIGN KEY (tenant_id, recipient_id) REFERENCES synthetic_notification_test.recipient (tenant_id, recipient_id)
);
CREATE TABLE IF NOT EXISTS synthetic_notification_test.audit (
  intent_id bigint PRIMARY KEY REFERENCES synthetic_notification_test.intent (id),
  tenant_id text NOT NULL,
  event_id text NOT NULL,
  recipient_id text NOT NULL,
  purpose text NOT NULL,
  action text NOT NULL CHECK (action = 'SYNTHETIC_INTENT_RECORDED')
);
