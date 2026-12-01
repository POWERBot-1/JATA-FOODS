import { Prisma } from "@/generated/prisma/client";
import { hashCommerceSessionToken, isCommerceSessionToken } from "./commerce-session-crypto";
import { databaseClock } from "./staff-authorization-transaction";
import type { SupplierMembershipCapability } from "./supplier-memberships";

export interface SupplierAuthorization {
  sessionToken: string;
  sessionId: string;
  principalId: string;
  principalVersion: number;
  membershipId: string;
  membershipVersion: number;
}
export class SupplierAuthorizationRejectedError extends Error {
  constructor() { super("Supplier capability is not authorized"); this.name = "SupplierAuthorizationRejectedError"; }
}
export async function lockSupplierAuthorization(tx: Prisma.TransactionClient, authorization: SupplierAuthorization,
  supplierId: string, capability: SupplierMembershipCapability) {
  if (!authorization || !isCommerceSessionToken(authorization.sessionToken) || !supplierId?.trim()) throw new SupplierAuthorizationRejectedError();
  const [session] = await tx.$queryRaw<Array<{ id: string; principalId: string; authenticatedAt: Date; expiresAt: Date;
    revokedAt: Date | null; rotatedAt: Date | null }>>`
    SELECT id, "principalId", "authenticatedAt", "expiresAt", "revokedAt", "rotatedAt"
    FROM "CommerceSession" WHERE "tokenHash" = ${hashCommerceSessionToken(authorization.sessionToken)} FOR SHARE`;
  if (!session) throw new SupplierAuthorizationRejectedError();
  const [principal] = await tx.$queryRaw<Array<{ id: string; kind: string; status: string; version: number; revokedAt: Date | null; suspendedAt: Date | null }>>`
    SELECT id, kind::text AS kind, status::text AS status, version, "revokedAt", "suspendedAt"
    FROM "CommercePrincipal" WHERE id = ${session.principalId} FOR SHARE`;
  const [supplier] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
    SELECT id, status::text AS status FROM "Supplier" WHERE id = ${supplierId} FOR SHARE`;
  const [membership] = await tx.$queryRaw<Array<{ id: string; status: string; version: number; capabilities: string[];
    expiresAt: Date | null; revokedAt: Date | null; approvedAt: Date | null; approvalRef: string | null }>>`
    SELECT id, status::text AS status, version, ARRAY(SELECT c::text FROM unnest(capabilities) c) AS capabilities,
      "expiresAt", "revokedAt", "approvedAt", "approvalRef" FROM "SupplierMembership"
    WHERE "supplierId" = ${supplierId} AND "principalId" = ${session.principalId} FOR SHARE`;
  const now = await databaseClock(tx);
  if (!principal || principal.kind !== "SUPPLIER" || principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt ||
      !supplier || supplier.status !== "APPROVED" || !membership || membership.status !== "ACTIVE" ||
      !membership.approvedAt || membership.approvedAt > now || !membership.approvalRef?.trim() || membership.revokedAt ||
      (membership.expiresAt && membership.expiresAt <= now) || !membership.capabilities.includes(capability) ||
      session.revokedAt || session.rotatedAt || session.authenticatedAt > now || session.expiresAt <= now ||
      session.id !== authorization.sessionId || principal.id !== authorization.principalId ||
      principal.version !== authorization.principalVersion || membership.id !== authorization.membershipId ||
      membership.version !== authorization.membershipVersion) throw new SupplierAuthorizationRejectedError();
  return { session, principal, membership, checkedAt: now };
}
export async function assertSupplierAuthorizationFresh(tx: Prisma.TransactionClient,
  actor: Awaited<ReturnType<typeof lockSupplierAuthorization>>) {
  const now = await databaseClock(tx);
  if (actor.session.expiresAt <= now || (actor.membership.expiresAt && actor.membership.expiresAt <= now)) {
    throw new SupplierAuthorizationRejectedError();
  }
  return now;
}
