import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { acknowledgeUnhandledWhatsAppReceipt, getUnhandledWhatsAppReceipt, listUnhandledWhatsAppReceipts } from "./whatsapp-unhandled-owner";

function setup(role = "OWNER") {
  const now = new Date();
  const principal = { actorStaffUserId: "owner-1", staffSessionId: "session-1", mfaVerifiedAt: now };
  const queryRaw = vi.fn().mockResolvedValue([]); const auditFind = vi.fn().mockResolvedValue({ id: "audit-1" });
  const auditCreate = vi.fn().mockResolvedValue({});
  const consentUpdate = vi.fn().mockResolvedValue({ count: 0 });
  const contactsFind = vi.fn().mockResolvedValue([]);
  const receiptFind = vi.fn().mockResolvedValue({ payload: { object: "whatsapp_business_account", entry: [] }, receivedAt: now });
  const tx = {
    staffSession: { findUnique: vi.fn().mockResolvedValue({ staffUserId: "owner-1", mfaVerifiedAt: now, expiresAt: new Date(now.getTime() + 60_000), revokedAt: null }) },
    staffUser: { findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE", role, mfaEnforced: true, mfaCredential: { verifiedAt: now, enabledAt: now } }) },
    auditEvent: { findFirst: auditFind, create: auditCreate }, whatsAppWebhookReceipt: { findUnique: receiptFind },
    messagingConsent: { updateMany: consentUpdate, upsert: vi.fn() }, buyerContact: { findMany: contactsFind },
    idempotencyRecord: { upsert: vi.fn().mockResolvedValue({}) },
    $queryRaw: queryRaw,
  };
  const db = { ...tx, $transaction: vi.fn(async (cb: (client: unknown) => unknown) => cb(tx)) } as unknown as PrismaClient;
  return { db, principal, queryRaw, auditFind, auditCreate, receiptFind, consentUpdate, contactsFind };
}

describe("unhandled WhatsApp webhook review", () => {
  it("denies non-owners before looking up any personal payload", async () => {
    const { db, principal, queryRaw, auditFind, receiptFind } = setup("SUPPORT");
    await expect(listUnhandledWhatsAppReceipts(db, principal)).rejects.toThrow("WhatsApp review unavailable");
    await expect(getUnhandledWhatsAppReceipt(db, principal, "a".repeat(64))).rejects.toThrow("WhatsApp review unavailable");
    expect(queryRaw.mock.calls.every((call) => !call[0].sql.includes('FROM "AuditEvent" AS pending'))).toBe(true);
    expect(auditFind).not.toHaveBeenCalled(); expect(receiptFind).not.toHaveBeenCalled();
  });

  it("requires an explicit owner attestation and appends a non-PII review once", async () => {
    const { db, principal, auditFind, auditCreate } = setup();
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, "a".repeat(64), false)).rejects.toThrow("WhatsApp review unavailable");
    auditFind.mockResolvedValueOnce({ id: "pending" }).mockResolvedValueOnce(null);
    expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, "a".repeat(64), true)).toMatchObject({ reviewed: true, replayed: false });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(auditCreate.mock.calls[0][0].data).toMatchObject({ action: "WHATSAPP_UNHANDLED_REVIEWED", metadata: { consentAndIdentityReviewed: true } });
    expect(await acknowledgeUnhandledWhatsAppReceipt(db, principal, "a".repeat(64), true)).toMatchObject({ reviewed: true, replayed: true });
    expect(auditCreate).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge an unresolved explicit STOP or an address with no consent record", async () => {
    const { db, principal, auditFind, auditCreate, receiptFind, consentUpdate } = setup();
    auditFind.mockImplementation(async ({ where }: { where: { action: string } }) =>
      where.action === "WHATSAPP_UNHANDLED_WEBHOOK" ? { id: "pending" } : null);
    receiptFind.mockResolvedValue({ payload: { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
      messages: [{ id: "wamid.synthetic", from_user_id: "US.synthetic", timestamp: "1795881600", text: { body: "STOP" } }],
    } }] }] }, receivedAt: new Date() });
    const hash = "a".repeat(64); const address = "+12025550123";
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).rejects.toThrow("WhatsApp review unavailable");
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [address])).rejects.toThrow("WhatsApp review unavailable");
    expect(auditCreate).not.toHaveBeenCalled();
    consentUpdate.mockResolvedValue({ count: 1 });
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [address])).resolves.toMatchObject({ reviewed: true });
    expect(consentUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "REVOKED" }) }));
    expect(JSON.stringify(auditCreate.mock.calls)).not.toContain(address);
  });

  it.each([{ unscopedCount: 1 }, { sanitizedCount: 1 }, { credentialReviewCount: 1 }])(
    "requires independent attestation for redacted fragments %s", async (metadata) => {
    const { db, principal, auditFind, auditCreate, receiptFind } = setup();
    auditFind.mockImplementation(async ({ where }: { where: { action: string } }) =>
      where.action === "WHATSAPP_UNHANDLED_WEBHOOK" ? { id: "pending", metadata } : null);
    receiptFind.mockResolvedValue({ payload: { object: "whatsapp_business_account", entry: [] }, receivedAt: new Date() });
    const hash = "b".repeat(64);
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).rejects.toThrow("WhatsApp review unavailable");
    expect(auditCreate).not.toHaveBeenCalled();
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [], true)).resolves.toMatchObject({ reviewed: true });
    expect(auditCreate.mock.calls[0][0].data.metadata).toMatchObject({ redactedFragmentsReviewed: true });
  });

  it("refuses index and payload results if the owner session expires during the reads", async () => {
    for (const view of ["index", "detail"] as const) {
      const { db, principal, auditCreate } = setup();
      let checks = 0;
      const clock = () => ++checks === 1 ? principal.mfaVerifiedAt : new Date(principal.mfaVerifiedAt.getTime() + 60_000);
      const operation = view === "index" ? listUnhandledWhatsAppReceipts(db, principal, clock)
        : getUnhandledWhatsAppReceipt(db, principal, "c".repeat(64), clock);
      await expect(operation).rejects.toThrow("WhatsApp review unavailable");
      expect(auditCreate).not.toHaveBeenCalled();
    }
  });

  it("rechecks expiry after the global and address locks before changing review or consent", async () => {
    const global = setup(); let checks = 0;
    const afterGlobal = () => ++checks === 1 ? global.principal.mfaVerifiedAt : new Date(global.principal.mfaVerifiedAt.getTime() + 60_000);
    await expect(acknowledgeUnhandledWhatsAppReceipt(global.db, global.principal, "a".repeat(64), true, [], false, afterGlobal))
      .rejects.toThrow("WhatsApp review unavailable");
    expect(global.auditFind).not.toHaveBeenCalled();
    expect(global.auditCreate).not.toHaveBeenCalled();

    const address = setup(); checks = 0;
    address.auditFind.mockImplementation(async ({ where }: { where: { action: string } }) =>
      where.action === "WHATSAPP_UNHANDLED_WEBHOOK" ? { id: "pending" } : null);
    const afterAddress = () => ++checks < 3 ? address.principal.mfaVerifiedAt : new Date(address.principal.mfaVerifiedAt.getTime() + 60_000);
    await expect(acknowledgeUnhandledWhatsAppReceipt(address.db, address.principal, "a".repeat(64), true, ["+12025550123"], false, afterAddress))
      .rejects.toThrow("WhatsApp review unavailable");
    expect(address.consentUpdate).not.toHaveBeenCalled();
    expect(address.auditCreate).not.toHaveBeenCalled();
  });

  it("limits the index and only returns flagged receipts to an owner", async () => {
    const { db, principal, queryRaw, auditFind, auditCreate, receiptFind } = setup();
    await listUnhandledWhatsAppReceipts(db, principal);
    expect(queryRaw).toHaveBeenCalledTimes(4);
    expect(queryRaw.mock.calls[3][0].sql).toContain("LIMIT 25");
    expect(queryRaw.mock.calls[3][0].sql).toContain("NOT EXISTS");
    expect(await getUnhandledWhatsAppReceipt(db, principal, "a".repeat(64))).toMatchObject({ payload: { object: "whatsapp_business_account" } });
    expect(auditCreate.mock.calls.map((call) => call[0].data.action)).toEqual(["WHATSAPP_UNHANDLED_INDEX_VIEWED", "WHATSAPP_UNHANDLED_RECEIPT_VIEWED"]);
    expect(JSON.stringify(auditCreate.mock.calls)).not.toContain("whatsapp_business_account");
    auditFind.mockResolvedValueOnce(null);
    await expect(getUnhandledWhatsAppReceipt(db, principal, "b".repeat(64))).rejects.toThrow("WhatsApp review unavailable");
    expect(receiptFind).toHaveBeenCalledTimes(1);
    await expect(getUnhandledWhatsAppReceipt(db, principal, "not-a-hash")).rejects.toThrow("WhatsApp review unavailable");
  });
});
