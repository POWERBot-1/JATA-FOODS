import { describe, expect, it, vi } from "vitest";
import { listCustomerBuyerContexts } from "@/lib/services/customer-buyer-context";

function membership(overrides: Record<string, unknown> = {}) {
  return {
    status: "ACTIVE",
    role: "BUYER_BUYER",
    capabilities: ["CATALOGUE_READ", "CART_READ", "ORDER_READ"],
    expiresAt: null,
    suspendedAt: null,
    revokedAt: null,
    tenant: {
      id: "tenant-1",
      status: "ACTIVE",
      buyer: {
        legalName: "Example Buyer Limited",
        tradingName: "Example Buyer",
        status: "ACTIVE",
      },
    },
    ...overrides,
  };
}

function fakeDb(rows: unknown[]) {
  return {
    buyerMembership: { findMany: vi.fn().mockResolvedValue(rows) },
  } as never;
}

describe("customer buyer context", () => {
  it("scopes every lookup to the authenticated principal and returns minimal organisation context", async () => {
    const db = fakeDb([membership()]);
    const result = await listCustomerBuyerContexts(db, "principal-1", new Date("2026-12-01T00:00:00Z"));
    const findMany = (db as unknown as { buyerMembership: { findMany: ReturnType<typeof vi.fn> } }).buyerMembership.findMany;

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { principalId: "principal-1" },
      orderBy: { createdAt: "asc" },
    }));
    expect(result).toEqual([{
      tenantId: "tenant-1",
      buyerName: "Example Buyer Limited",
      tradingName: "Example Buyer",
      buyerStatus: "ACTIVE",
      tenantStatus: "ACTIVE",
      membershipStatus: "ACTIVE",
      role: "BUYER_BUYER",
      capabilities: ["CATALOGUE_READ", "CART_READ", "ORDER_READ"],
      expiresAt: null,
    }]);
    expect(JSON.stringify(result)).not.toContain("principal-1");
  });

  it("never exposes capabilities for pending, suspended or revoked memberships", async () => {
    const db = fakeDb([
      membership({ status: "PENDING" }),
      membership({ status: "SUSPENDED" }),
      membership({ status: "REVOKED" }),
      membership({ suspendedAt: new Date("2026-11-30T00:00:00Z") }),
      membership({ revokedAt: new Date("2026-11-30T00:00:00Z") }),
    ]);
    const result = await listCustomerBuyerContexts(db, "principal-1", new Date("2026-12-01T00:00:00Z"));
    expect(result).toHaveLength(5);
    expect(result.every((item) => item.capabilities.length === 0)).toBe(true);
  });

  it("never exposes capabilities for expired memberships or inactive buyer organisations", async () => {
    const db = fakeDb([
      membership({ expiresAt: new Date("2026-11-30T23:59:59Z") }),
      membership({ tenant: { status: "SUSPENDED", buyer: { legalName: "Suspended", tradingName: null, status: "ACTIVE" } } }),
      membership({ tenant: { status: "ACTIVE", buyer: { legalName: "Inactive", tradingName: null, status: "PENDING" } } }),
    ]);
    const result = await listCustomerBuyerContexts(db, "principal-1", new Date("2026-12-01T00:00:00Z"));
    expect(result.every((item) => item.capabilities.length === 0)).toBe(true);
  });

  it("returns an empty list when the principal has no buyer memberships", async () => {
    const result = await listCustomerBuyerContexts(fakeDb([]), "principal-1");
    expect(result).toEqual([]);
  });
});
