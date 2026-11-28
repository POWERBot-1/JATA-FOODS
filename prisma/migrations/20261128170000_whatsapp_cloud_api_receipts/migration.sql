CREATE TABLE "WhatsAppWebhookReceipt" (
  "id" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WhatsAppWebhookReceipt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsAppWebhookReceipt_payloadHash_key"
  ON "WhatsAppWebhookReceipt"("payloadHash");

CREATE INDEX "WhatsAppWebhookReceipt_receivedAt_idx"
  ON "WhatsAppWebhookReceipt"("receivedAt");
