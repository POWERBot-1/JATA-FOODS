import { describe, expect, it, vi } from "vitest";
import {
  completeCommerceSessionStepUp,
  issueCommerceSession,
  resolveCommerceSession,
  revokeCommerceSession,
} from "./commerce-sessions";
import { createCommerceSessionToken, hashCommerceSessionToken } from "./commerce-session-crypto";
import { CustomerStepUpRequiredError } from "./customer-step-up";

const now = new Date("2026-11-30T12:00:00.000Z");
const identity = {
  issuer: "https://identity.example.test",
  subject: "immutable-subject-123",
  verifiedAt: new Date("2026-11-30T11:59:00.000Z"),
  assurance: "PASSWORDLESS_VERIFIED" as const,
};

function mockDb() {
  const tx = {
    commerceExternalIdentity: {
      findUnique: vi.fn().mockResolvedValue({
        principalId: "principal_1",
        verifiedAt: new Date("2026-11-30T11:00:00.000Z"),
        principal: { id: "principal_1", kind: "CUSTOMER", status: "ACTIVE" },
      }),
    },
    commerceSession: {
      create: vi.fn().mockResolvedValue({ principalId: "principal_1" }),
    },
  };
  const db = {
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    commerceSession: {
      findUnique: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  return { db, tx };
}

describe("commerce session lifecycle", () => {
  it("issues digest-only sessions for an existing active customer identity mapping", async () => {
    const { db, tx } = mockDb();
    const issued = await issueCommerceSession(db as never, identity, now);
    expect(issued.principalId).toBe("principal_1");
    expect(issued.expiresAt.getTime()).toBe(now.getTime() + 8 * 60 * 60 * 1000);
    expect(tx.commerceSession.create).toHaveBeenCalledOnce();
    const data = tx.commerceSession.create.mock.calls[0][0].data;
    expect(data.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.tokenHash).not.toBe(issued.token);
  });

  it("stores OIDC assurance and the provider auth_time separately from server verification time", async () => {
    const { db, tx } = mockDb();
    const authenticatedAt = new Date(now.getTime() - 2 * 60 * 1000);
    await issueCommerceSession(db as never, {
      ...identity,
      verifiedAt: now,
      authenticatedAt,
      assurance: "OIDC_VERIFIED",
    }, now);
    const data = tx.commerceSession.create.mock.calls[0][0].data;
    expect(data.assurance).toBe("OIDC_VERIFIED");
    expect(data.authenticatedAt).toEqual(authenticatedAt);
  });

  it("rejects an OIDC authentication time older than the required ten-minute window", async () => {
    const { db, tx } = mockDb();
    await expect(issueCommerceSession(db as never, {
      ...identity,
      verifiedAt: now,
      authenticatedAt: new Date(now.getTime() - 10 * 60 * 1000 - 1),
      assurance: "OIDC_VERIFIED",
    }, now)).rejects.toThrow();
    expect(tx.commerceSession.create).not.toHaveBeenCalled();
  });

  it("fails closed for missing, inactive, non-customer or unverified identity mappings", async () => {
    for (const mapping of [
      null,
      { principalId: "p", verifiedAt: identity.verifiedAt, principal: { id: "p", kind: "CUSTOMER", status: "SUSPENDED" } },
      { principalId: "p", verifiedAt: identity.verifiedAt, principal: { id: "p", kind: "SUPPLIER", status: "ACTIVE" } },
      { principalId: "p", verifiedAt: new Date("2026-11-30T12:01:00Z"), principal: { id: "p", kind: "CUSTOMER", status: "ACTIVE" } },
    ]) {
      const { db, tx } = mockDb();
      tx.commerceExternalIdentity.findUnique.mockResolvedValue(mapping);
      await expect(issueCommerceSession(db as never, identity, now)).rejects.toThrow();
      expect(tx.commerceSession.create).not.toHaveBeenCalled();
    }
  });

  it("completes OIDC step-up only for the same live session and immutable identity", async () => {
    const token = createCommerceSessionToken();
    const providerAuthenticatedAt = new Date(now.getTime() - 30_000);
    const previousAuthenticatedAt = new Date(now.getTime() - 8 * 60 * 1000);
    const rows: unknown[][] = [
      [{ id: "session_1", principalId: "principal_1", authenticatedAt: previousAuthenticatedAt,
        expiresAt: new Date(now.getTime() + 60_000), revokedAt: null, rotatedAt: null }],
      [{ id: "principal_1", kind: "CUSTOMER", status: "ACTIVE", revokedAt: null, suspendedAt: null }],
      [{ principalId: "principal_1", verifiedAt: new Date(now.getTime() - 60_000) }],
      [{ now }],
    ];
    const tx = {
      $queryRaw: vi.fn(async () => rows.shift() ?? []),
      commerceSession: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      auditEvent: { create: vi.fn().mockResolvedValue({ id: "audit_1" }) },
    };
    const db = { $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) };

    const result = await completeCommerceSessionStepUp(db as never, {
      sessionId: "session_1",
      sessionToken: token,
      identity: { issuer: identity.issuer, subject: identity.subject, authenticatedAt: providerAuthenticatedAt },
    }, now);

    expect(result).toEqual({ expiresAt: new Date(now.getTime() + 60_000), authenticatedAt: providerAuthenticatedAt });
    expect(tx.commerceSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "session_1", tokenHash: hashCommerceSessionToken(token) }),
      data: { authenticatedAt: providerAuthenticatedAt },
    }));
    expect(tx.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: "CUSTOMER_STEP_UP_COMPLETED", entityId: "principal_1" }),
    }));
  });

  it("rejects step-up when the verified external identity belongs to a different principal", async () => {
    const token = createCommerceSessionToken();
    const rows: unknown[][] = [
      [{ id: "session_1", principalId: "principal_1", authenticatedAt: new Date(now.getTime() - 8 * 60 * 1000),
        expiresAt: new Date(now.getTime() + 60_000), revokedAt: null, rotatedAt: null }],
      [{ id: "principal_1", kind: "CUSTOMER", status: "ACTIVE", revokedAt: null, suspendedAt: null }],
      [{ principalId: "different_principal", verifiedAt: new Date(now.getTime() - 60_000) }],
      [{ now }],
    ];
    const tx = {
      $queryRaw: vi.fn(async () => rows.shift() ?? []),
      commerceSession: { updateMany: vi.fn() },
      auditEvent: { create: vi.fn() },
    };
    const db = { $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) };
    await expect(completeCommerceSessionStepUp(db as never, {
      sessionId: "session_1",
      sessionToken: token,
      identity: { issuer: identity.issuer, subject: identity.subject, authenticatedAt: new Date(now.getTime() - 30_000) },
    }, now)).rejects.toBeInstanceOf(CustomerStepUpRequiredError);
    expect(tx.commerceSession.updateMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });

  it("resolves only active, unexpired, unrevoked customer sessions", async () => {
    const { db } = mockDb();
    const token = createCommerceSessionToken();
    (db.commerceSession.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "session_1",
      principalId: "principal_1",
      assurance: "PASSWORDLESS_VERIFIED",
      expiresAt: new Date(now.getTime() + 1000),
      revokedAt: null,
      authenticatedAt: new Date(now.getTime() - 1000),
      principal: { status: "ACTIVE", kind: "CUSTOMER" },
    });
    const result = await resolveCommerceSession(db as never, token, now);
    expect(result?.principalId).toBe("principal_1");
    expect(db.commerceSession.findUnique).toHaveBeenCalledWith({
      where: { tokenHash: hashCommerceSessionToken(token) },
      select: expect.any(Object),
    });
  });

  it("rejects pending, suspended, revoked and rotated customer authority", async () => {
    const token = createCommerceSessionToken();
    const base = { id: "session_1", principalId: "principal_1", assurance: "PASSWORDLESS_VERIFIED",
      expiresAt: new Date(now.getTime() + 1000), revokedAt: null, rotatedAt: null,
      authenticatedAt: new Date(now.getTime() - 1000),
      principal: { status: "ACTIVE", kind: "CUSTOMER", revokedAt: null, suspendedAt: null } };
    for (const change of [
      { principal: { ...base.principal, status: "PENDING" } },
      { principal: { ...base.principal, revokedAt: now } },
      { principal: { ...base.principal, suspendedAt: now } },
      { rotatedAt: now },
      { revokedAt: now },
    ]) {
      const { db } = mockDb();
      db.commerceSession.findUnique.mockResolvedValue({ ...base, ...change });
      expect(await resolveCommerceSession(db as never, token, now)).toBeNull();
    }
  });

  it("rejects malformed credentials without querying the database", async () => {
    const { db } = mockDb();
    expect(await resolveCommerceSession(db as never, "not-a-token", now)).toBeNull();
    expect(db.commerceSession.findUnique).not.toHaveBeenCalled();
  });

  it("revokes only the matching active session digest", async () => {
    const { db } = mockDb();
    const token = createCommerceSessionToken();
    await revokeCommerceSession(db as never, token, now);
    expect(db.commerceSession.updateMany).toHaveBeenCalledWith({
      where: { tokenHash: hashCommerceSessionToken(token), revokedAt: null },
      data: { revokedAt: now },
    });
  });
});
