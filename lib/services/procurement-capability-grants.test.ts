import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeProcurementReviewCapability,
  ProcurementCapabilityGrantRejectedError,
} from "./procurement-capability-grants";

const now = new Date("2026-12-02T12:00:00.000Z");
const mfaVerifiedAt = new Date(now.getTime() - 30_000);
const input = {
  sessionToken: "a".repeat(43),
  sessionId: "session-owner",
  actorStaffUserId: "owner-1",
  actorCommerceVersion: 4,
  targetStaffUserId: "procurement-1",
  action: "GRANT" as const,
  expectedVersion: 7,
  reasonCode: "ROLE_ASSIGNMENT" as const,
  now,
};

function database(overrides: { session?: Record<string, unknown> | null; owner?: Record<string, unknown> | null;
  credential?: Record<string, unknown> | null; target?: Record<string, unknown> } = {}) {
  const rows = {
    clock: { now },
    session: overrides.session === null ? null : { id: "session-owner", staffUserId: "owner-1", mfaVerifiedAt, expiresAt: new Date(now.getTime() + 60_000), revokedAt: null, ...overrides.session },
    owner: overrides.owner === null ? null : { id: "owner-1", status: "ACTIVE", role: "OWNER", commerceVersion: 4, mfaEnforced: true, ...overrides.owner },
    credential: overrides.credential === null ? null : { verifiedAt: new Date(now.getTime() - 60_000), enabledAt: new Date(now.getTime() - 60_000), ...overrides.credential },
    target: { id: "procurement-1", role: "PROCUREMENT", status: "ACTIVE", commerceVersion: 7, mfaEnforced: true, capabilities: ["PROCUREMENT_DRAFT"], ...overrides.target },
  };
  let query = 0;
  const tx = {
    $queryRaw: vi.fn(async () => {
      query += 1;
      if (query === 1) return rows.session ? [rows.session] : [];
      if (query === 2) return [rows.clock];
      if (query === 3) return rows.owner ? [rows.owner] : [];
      if (query === 4) return rows.credential ? [rows.credential] : [];
      if (query === 5) return rows.target ? [rows.target] : [];
      return [];
    }),
    staffUser: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    auditEvent: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
  };
  const db = { $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(tx)) };
  return { db, tx };
}

describe("owner-controlled procurement review capability grants", () => {
  beforeEach(() => vi.clearAllMocks());

  it("grants only the dedicated capability to an active procurement staff member and audits atomically", async () => {
    const { db, tx } = database();
    const result = await changeProcurementReviewCapability(db as never, input);
    expect(result).toEqual({
      targetStaffUserId: "procurement-1", capability: "PROCUREMENT_REVIEW",
      action: "GRANT", commerceVersion: 8, changed: true,
    });
    expect(tx.staffUser.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "procurement-1", role: "PROCUREMENT", status: "ACTIVE", commerceVersion: 7 },
      data: expect.objectContaining({
        commerceCapabilities: { set: ["PROCUREMENT_DRAFT", "PROCUREMENT_REVIEW"] },
        commerceVersion: { increment: 1 },
      }),
    }));
    expect(tx.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        actorId: "owner-1",
        action: "STAFF_PROCUREMENT_REVIEW_GRANTED",
        entityType: "StaffUser",
        entityId: "procurement-1",
      }),
    }));
  });

  it("rejects revoked or stale owner sessions before changing the target", async () => {
    const revoked = database({ session: { revokedAt: now } });
    await expect(changeProcurementReviewCapability(revoked.db as never, input))
      .rejects.toBeInstanceOf(ProcurementCapabilityGrantRejectedError);
    expect(revoked.tx.staffUser.updateMany).not.toHaveBeenCalled();

    const stale = database({ session: { mfaVerifiedAt: new Date(now.getTime() - 300_001) } });
    await expect(changeProcurementReviewCapability(stale.db as never, input))
      .rejects.toBeInstanceOf(ProcurementCapabilityGrantRejectedError);
    expect(stale.tx.staffUser.updateMany).not.toHaveBeenCalled();
  });

  it("does not treat a role label as owner authority without the bootstrap owner record", async () => {
    const { db, tx } = database({ owner: null });
    await expect(changeProcurementReviewCapability(db as never, input))
      .rejects.toBeInstanceOf(ProcurementCapabilityGrantRejectedError);
    expect(tx.staffUser.updateMany).not.toHaveBeenCalled();
  });

  it("rejects non-procurement, inactive, or non-MFA target accounts", async () => {
    for (const target of [
      { role: "OPERATIONS" }, { status: "SUSPENDED" }, { mfaEnforced: false },
    ]) {
      const { db, tx } = database({ target });
      await expect(changeProcurementReviewCapability(db as never, input))
        .rejects.toBeInstanceOf(ProcurementCapabilityGrantRejectedError);
      expect(tx.staffUser.updateMany).not.toHaveBeenCalled();
    }
  });

  it("treats an already-applied grant as an idempotent no-op", async () => {
    const { db, tx } = database({ target: { capabilities: ["PROCUREMENT_REVIEW"] } });
    const result = await changeProcurementReviewCapability(db as never, input);
    expect(result.changed).toBe(false);
    expect(result.commerceVersion).toBe(7);
    expect(tx.staffUser.updateMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });

  it("rejects stale expected versions and self-grants", async () => {
    const stale = database();
    await expect(changeProcurementReviewCapability(stale.db as never, { ...input, expectedVersion: 6 }))
      .rejects.toBeInstanceOf(ProcurementCapabilityGrantRejectedError);
    await expect(changeProcurementReviewCapability(stale.db as never, {
      ...input, targetStaffUserId: "owner-1",
    })).rejects.toBeInstanceOf(ProcurementCapabilityGrantRejectedError);
  });
});
