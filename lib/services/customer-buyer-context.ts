import { PrismaClient } from "@/generated/prisma/client";

export interface CustomerBuyerContext {
  tenantId: string;
  buyerName: string;
  tradingName: string | null;
  buyerStatus: string;
  tenantStatus: string;
  membershipStatus: string;
  role: string;
  capabilities: string[];
  expiresAt: Date | null;
}

/**
 * Returns only organisations explicitly linked to this authenticated principal.
 * Capabilities are informational UI context and are exposed only while the
 * membership, tenant and buyer are all active and the membership is unexpired.
 * Every write/read workflow must still re-authorize against current DB state.
 */
export async function listCustomerBuyerContexts(
  db: PrismaClient,
  principalId: string,
  now = new Date(),
): Promise<CustomerBuyerContext[]> {
  const memberships = await db.buyerMembership.findMany({
    where: { principalId },
    orderBy: { createdAt: "asc" },
    select: {
      status: true,
      role: true,
      capabilities: true,
      expiresAt: true,
      suspendedAt: true,
      revokedAt: true,
      tenant: {
        select: {
          id: true,
          status: true,
          buyer: {
            select: {
              legalName: true,
              tradingName: true,
              status: true,
            },
          },
        },
      },
    },
  });

  return memberships.map((membership) => {
    const active =
      membership.status === "ACTIVE" &&
      membership.suspendedAt === null &&
      membership.revokedAt === null &&
      (membership.expiresAt === null || membership.expiresAt > now) &&
      membership.tenant.status === "ACTIVE" &&
      membership.tenant.buyer.status === "ACTIVE";

    return {
      tenantId: membership.tenant.id,
      buyerName: membership.tenant.buyer.legalName,
      tradingName: membership.tenant.buyer.tradingName,
      buyerStatus: membership.tenant.buyer.status,
      tenantStatus: membership.tenant.status,
      membershipStatus: membership.status,
      role: membership.role,
      capabilities: active ? membership.capabilities : [],
      expiresAt: membership.expiresAt,
    };
  });
}
