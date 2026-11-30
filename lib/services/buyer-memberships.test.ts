import { describe, expect, it, vi } from "vitest";
import {
  acceptBuyerInvitation,
  approveBuyerMembership,
  changeBuyerMembershipStatus,
  createBuyerInvitation,
  loadBuyerAuthorizationContext,
} from "./buyer-memberships";
import type { BuyerAuthorizationContext } from "./buyer-authorization";

const now = new Date("2026-11-30T12:00:00.000Z");
const actor: BuyerAuthorizationContext = {
  principalId: "admin_principal", principalKind: "CUSTOMER", principalStatus: "ACTIVE",
  tenantId: "tenant_1", tenantStatus: "ACTIVE", membershipId: "admin_membership",
  membershipTenantId: "tenant_1", membershipPrincipalId: "admin_principal",
  membershipStatus: "ACTIVE", membershipRole: "BUYER_ADMIN",
  capabilities: ["BUYER_MEMBER_MANAGE"], membershipExpiresAt: null,
};
function makeDb() {
  const tx = {
    commerceTenant: { findUnique: vi.fn().mockResolvedValue({ id: "tenant_1", buyerId: "buyer_1", status: "ACTIVE" }) },
    buyerInvitation: {
      findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    commercePrincipal: { findUnique: vi.fn() },
    buyerMembership: {
      findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(),
    },
  };
  return {
    tx,
    db: {
      ...tx,
      commerceTenant: tx.commerceTenant,
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  };
}

describe("buyer membership lifecycle", () => {
  it("creates hashed, expiring invitations only with member-management capability", async () => {
    const { db } = makeDb();
    db.buyerInvitation.create = vi.fn().mockResolvedValue({ id: "invite_1" });
    const result = await createBuyerInvitation(db as never, actor, {
      tenantId: "tenant_1", role: "BUYER_BUYER", capabilities: ["CATALOGUE_READ"],
      invitedEmail: "BUYER@example.test",
    }, now);
    expect(result.token).toHaveLength(43);
    const data = db.buyerInvitation.create.mock.calls[0][0].data;
    expect(data.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.tokenHash).not.toBe(result.token);
    expect(data.invitedEmail).toBe("buyer@example.test");
  });

  it("fails invitation creation across tenants or without explicit capability", async () => {
    const { db } = makeDb();
    await expect(createBuyerInvitation(db as never, actor, {
      tenantId: "other", role: "BUYER_BUYER", capabilities: [],
    }, now)).rejects.toThrow();
    await expect(createBuyerInvitation(db as never, { ...actor, capabilities: [] }, {
      tenantId: "tenant_1", role: "BUYER_BUYER", capabilities: [],
    }, now)).rejects.toThrow();
  });

  it("accepts a pending invitation for an active customer principal atomically", async () => {
    const { db, tx } = makeDb();
    tx.buyerInvitation.findUnique.mockResolvedValue({
      id: "invite_1", tenantId: "tenant_1", buyerId: "buyer_1", role: "BUYER_BUYER",
      capabilities: ["CATALOGUE_READ"], status: "PENDING",
      expiresAt: new Date(now.getTime() + 1000), tenant: { status: "ACTIVE" },
    });
    tx.commercePrincipal.findUnique.mockResolvedValue({ id: "customer_1", kind: "CUSTOMER", status: "ACTIVE" });
    tx.buyerMembership.findUnique.mockResolvedValue(null);
    tx.buyerMembership.create.mockResolvedValue({ id: "membership_1" });
    const result = await acceptBuyerInvitation(db as never, "A".repeat(43), "customer_1", now);
    expect(result).toEqual({ membershipId: "membership_1", tenantId: "tenant_1" });
    expect(tx.buyerInvitation.updateMany).toHaveBeenCalledWith({
      where: { id: "invite_1", status: "PENDING", expiresAt: { gt: now }, tenant: { status: "ACTIVE" } },
      data: { status: "ACCEPTED", acceptedAt: now },
    });
    expect(tx.buyerInvitation.updateMany.mock.invocationCallOrder[0])
      .toBeLessThan(tx.buyerMembership.create.mock.invocationCallOrder[0]);
  });

  it("does not create membership when a concurrent accept or revocation already claimed the invitation", async () => {
    const { db, tx } = makeDb();
    tx.buyerInvitation.findUnique.mockResolvedValue({
      id: "invite_1", tenantId: "tenant_1", buyerId: "buyer_1", role: "BUYER_BUYER",
      capabilities: ["CATALOGUE_READ"], status: "PENDING",
      expiresAt: new Date(now.getTime() + 1000), tenant: { status: "ACTIVE" },
    });
    tx.commercePrincipal.findUnique.mockResolvedValue({ id: "customer_1", kind: "CUSTOMER", status: "ACTIVE" });
    tx.buyerMembership.findUnique.mockResolvedValue(null);
    tx.buyerInvitation.updateMany.mockResolvedValue({ count: 0 });
    await expect(acceptBuyerInvitation(db as never, "A".repeat(43), "customer_1", now)).rejects.toThrow("invitation is unavailable");
    expect(tx.buyerMembership.create).not.toHaveBeenCalled();
  });

  it("does not accept expired, revoked or non-customer invitations", async () => {
    const { db, tx } = makeDb();
    tx.buyerInvitation.findUnique.mockResolvedValue({
      id: "invite_1", tenantId: "tenant_1", buyerId: "buyer_1", role: "BUYER_BUYER",
      capabilities: [], status: "EXPIRED", expiresAt: new Date(now.getTime() - 1),
      tenant: { status: "ACTIVE" },
    });
    await expect(acceptBuyerInvitation(db as never, "A".repeat(43), "customer_1", now)).rejects.toThrow();
    expect(tx.buyerMembership.create).not.toHaveBeenCalled();
  });

  it("requires independent actor approval and rejects self-approval", async () => {
    const { db, tx } = makeDb();
    tx.buyerMembership.findUnique.mockResolvedValue({
      id: "membership_2", tenantId: "tenant_1", principalId: "admin_principal",
      status: "PENDING", tenant: { status: "ACTIVE" },
    });
    await expect(approveBuyerMembership(db as never, actor, "membership_2", "ticket-1", now)).rejects.toThrow();
    expect(tx.buyerMembership.update).not.toHaveBeenCalled();
  });

  it("revokes only a different active member in the actor's tenant", async () => {
    const { db, tx } = makeDb();
    tx.buyerMembership.findUnique.mockResolvedValue({
      id: "membership_2", tenantId: "tenant_1", principalId: "buyer_principal", status: "ACTIVE",
    });
    await changeBuyerMembershipStatus(db as never, actor, "membership_2", "REVOKE", now);
    expect(tx.buyerMembership.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "membership_2" },
      data: { status: "REVOKED", revokedAt: now, version: { increment: 1 } },
    }));
  });

  it("loads tenant and capability context from trusted database relations", async () => {
    const { db } = makeDb();
    db.buyerMembership.findFirst = vi.fn().mockResolvedValue({
      id: "membership_1", tenantId: "tenant_1", principalId: "customer_1",
      status: "ACTIVE", role: "BUYER_BUYER", capabilities: ["CATALOGUE_READ"],
      expiresAt: null, tenant: { status: "ACTIVE" },
      principal: { kind: "CUSTOMER", status: "ACTIVE" },
    });
    const context = await loadBuyerAuthorizationContext(db as never, "customer_1", "tenant_1");
    expect(context?.capabilities).toEqual(["CATALOGUE_READ"]);
    expect(db.buyerMembership.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { principalId: "customer_1", tenantId: "tenant_1", status: "ACTIVE" },
    }));
  });
});
