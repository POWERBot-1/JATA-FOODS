import { describe, expect, it, vi } from "vitest";
import { issueSupplierCommerceSession, resolveSupplierCommerceSession } from "./supplier-commerce-sessions";
import { createCommerceSessionToken, hashCommerceSessionToken } from "./commerce-session-crypto";

const now = new Date("2026-12-01T12:00:00.000Z");
const identity = {
  issuer: "https://identity.example.test",
  subject: "verified-supplier-subject",
  verifiedAt: new Date("2026-12-01T11:59:00.000Z"),
  assurance: "MFA_VERIFIED" as const,
};

function setup() {
  const tx = {
    commerceExternalIdentity: {
      findUnique: vi.fn().mockResolvedValue({
        principalId: "supplier_principal_1",
        verifiedAt: new Date("2026-12-01T11:00:00.000Z"),
        principal: { id: "supplier_principal_1", kind: "SUPPLIER", status: "ACTIVE", revokedAt: null, suspendedAt: null },
      }),
    },
    supplierMembership: {
      findMany: vi.fn().mockResolvedValue([{ supplierId: "supplier_1" }]),
    },
    commerceSession: {
      create: vi.fn().mockResolvedValue({ id: "session_1" }),
    },
  };
  const db = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    commerceSession: { findUnique: vi.fn() },
    supplierMembership: {
      findMany: vi.fn().mockResolvedValue([{ supplierId: "supplier_1" }]),
      findFirst: vi.fn().mockResolvedValue({
        id: "membership_1", supplierId: "supplier_1", principalId: "supplier_principal_1",
        role: "SUPPLIER_ADMIN", capabilities: ["OFFER_READ", "OFFER_WRITE"],
      }),
    },
  };
  return { db, tx };
}

describe("supplier commerce session isolation", () => {
  it("issues a supplier session only for a verified, active supplier principal with one approved membership", async () => {
    const { db, tx } = setup();
    const issued = await issueSupplierCommerceSession(db as never, identity, now);
    expect(issued.principalId).toBe("supplier_principal_1");
    expect(issued.supplierId).toBe("supplier_1");
    expect(tx.commerceSession.create).toHaveBeenCalledOnce();
    const data = tx.commerceSession.create.mock.calls[0][0].data;
    expect(data.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.tokenHash).not.toBe(issued.token);
  });

  it("rejects customer principals and ambiguous or missing memberships without issuing a session", async () => {
    for (const change of [
      { principal: { id: "p", kind: "CUSTOMER", status: "ACTIVE", revokedAt: null, suspendedAt: null } },
      { memberships: [] },
      { memberships: [{ supplierId: "supplier_1" }, { supplierId: "supplier_2" }] },
    ]) {
      const { db, tx } = setup();
      if ("principal" in change) tx.commerceExternalIdentity.findUnique.mockResolvedValue({
        principalId: "p", verifiedAt: identity.verifiedAt, principal: change.principal,
      });
      if ("memberships" in change) tx.supplierMembership.findMany.mockResolvedValue(change.memberships);
      await expect(issueSupplierCommerceSession(db as never, identity, now)).rejects.toThrow();
      expect(tx.commerceSession.create).not.toHaveBeenCalled();
    }
  });

  it("resolves supplier sessions from the cookie token and server-side membership only", async () => {
    const { db } = setup();
    const token = createCommerceSessionToken();
    db.commerceSession.findUnique.mockResolvedValue({
      id: "session_1", principalId: "supplier_principal_1",
      assurance: "MFA_VERIFIED", expiresAt: new Date(now.getTime() + 60_000),
      revokedAt: null, rotatedAt: null, authenticatedAt: new Date(now.getTime() - 60_000),
      principal: { kind: "SUPPLIER", status: "ACTIVE", revokedAt: null, suspendedAt: null },
    });
    const result = await resolveSupplierCommerceSession(db as never, token, now);
    expect(result?.supplierId).toBe("supplier_1");
    expect(result?.membership.capabilities).toEqual(["OFFER_READ", "OFFER_WRITE"]);
    expect(db.commerceSession.findUnique).toHaveBeenCalledWith({
      where: { tokenHash: hashCommerceSessionToken(token) }, select: expect.any(Object),
    });
  });

  it("rejects ambiguous supplier memberships and non-supplier or revoked sessions", async () => {
    const token = createCommerceSessionToken();
    const base = {
      id: "session_1", principalId: "supplier_principal_1", assurance: "MFA_VERIFIED",
      expiresAt: new Date(now.getTime() + 60_000), revokedAt: null, rotatedAt: null,
      authenticatedAt: new Date(now.getTime() - 60_000),
      principal: { kind: "SUPPLIER", status: "ACTIVE", revokedAt: null, suspendedAt: null },
    };
    {
      const { db } = setup();
      db.commerceSession.findUnique.mockResolvedValue(base);
      db.supplierMembership.findMany.mockResolvedValue([{ supplierId: "one" }, { supplierId: "two" }]);
      expect(await resolveSupplierCommerceSession(db as never, token, now)).toBeNull();
    }
    for (const change of [
      { principal: { ...base.principal, kind: "CUSTOMER" } },
      { revokedAt: now },
      { principal: { ...base.principal, status: "SUSPENDED" } },
    ]) {
      const { db } = setup();
      db.commerceSession.findUnique.mockResolvedValue({ ...base, ...change });
      expect(await resolveSupplierCommerceSession(db as never, token, now)).toBeNull();
    }
  });

  it("rejects malformed credentials before database access", async () => {
    const { db } = setup();
    expect(await resolveSupplierCommerceSession(db as never, "bad-token", now)).toBeNull();
    expect(db.commerceSession.findUnique).not.toHaveBeenCalled();
  });
});
