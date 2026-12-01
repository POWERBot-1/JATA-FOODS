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
    expect(queryRaw).not.toHaveBeenCalled(); expect(auditFind).not.toHaveBeenCalled(); expect(receiptFind).not.toHaveBeenCalled();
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

  it("requires a separate attestation for fragments omitted or repaired in the stored projection", async () => {
    const { db, principal, auditFind, auditCreate, receiptFind } = setup();
    auditFind.mockImplementation(async ({ where }: { where: { action: string } }) =>
      where.action === "WHATSAPP_UNHANDLED_WEBHOOK" ? { id: "pending", metadata: { unscopedCount: 1, sanitizedCount: 0 } } : null);
    receiptFind.mockResolvedValue({ payload: { object: "whatsapp_business_account", entry: [] }, receivedAt: new Date() });
    const hash = "b".repeat(64);
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true)).rejects.toThrow("WhatsApp review unavailable");
    expect(auditCreate).not.toHaveBeenCalled();
    await expect(acknowledgeUnhandledWhatsAppReceipt(db, principal, hash, true, [], true)).resolves.toMatchObject({ reviewed: true });
    expect(auditCreate.mock.calls[0][0].data.metadata).toMatchObject({ redactedFragmentsReviewed: true });
  });

  it("limits the index and only returns flagged receipts to an owner", async () => {
    const { db, principal, queryRaw, auditFind, receiptFind } = setup();
    await listUnhandledWhatsAppReceipts(db, principal);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw.mock.calls[0][0].sql).toContain("LIMIT 25");
    expect(queryRaw.mock.calls[0][0].sql).toContain("NOT EXISTS");
    expect(await getUnhandledWhatsAppReceipt(db, principal, "a".repeat(64))).toMatchObject({ payload: { object: "whatsapp_business_account" } });
    auditFind.mockResolvedValueOnce(null);
    await expect(getUnhandledWhatsAppReceipt(db, principal, "b".repeat(64))).rejects.toThrow("WhatsApp review unavailable");
    expect(receiptFind).toHaveBeenCalledTimes(1);
    await expect(getUnhandledWhatsAppReceipt(db, principal, "not-a-hash")).rejects.toThrow("WhatsApp review unavailable");
  });
});
