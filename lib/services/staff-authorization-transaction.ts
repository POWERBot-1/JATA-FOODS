import { Prisma } from "@/generated/prisma/client";
import { hashSessionToken, isRecentMfaVerification } from "./staff-sessions";

export class StaffAuthorizationRejectedError extends Error {
  constructor() { super("Staff capability is not authorized"); this.name = "StaffAuthorizationRejectedError"; }
}

export interface StaffAuthorization {
  sessionToken: string;
  sessionId: string;
  staffUserId: string;
  staffVersion: number;
}
export type StaffCommercePermission = "PROCUREMENT_REVIEW" | "PROCUREMENT_DRAFT" | "CAPACITY_MANAGE" | "OFFER_WRITE" |
  "RECEIPT_REVIEW" | "STOCK_OWNERSHIP" | "STOCK_QUALITY" | "STOCK_ADJUST" | "SUPPLIER_MEMBER_MANAGE" | "BUYER_MEMBER_MANAGE";
export interface LockedStaff {
  sessionId: string;
  sessionExpiresAt: Date;
  staffUserId: string;
  staffVersion: number;
  role: string;
  mfaVerifiedAt: Date;
  checkedAt: Date;
}

export async function databaseClock(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!row || !(row.now instanceof Date) || !Number.isFinite(row.now.getTime())) throw new StaffAuthorizationRejectedError();
  return row.now;
}

/**
 * Authority comes only from the opaque staff bearer and the current explicit
 * database grant. Locks serialize revocation, grant changes, and MFA disablement.
 * Staff role labels do not imply any commerce capability.
 */
export async function lockStaffAuthorization(tx: Prisma.TransactionClient, authorization: StaffAuthorization,
  permission: StaffCommercePermission): Promise<LockedStaff> {
  if (!authorization || !/^[A-Za-z0-9_-]{43}$/.test(authorization.sessionToken ?? "") ||
      !["PROCUREMENT_REVIEW", "PROCUREMENT_DRAFT", "CAPACITY_MANAGE", "OFFER_WRITE", "RECEIPT_REVIEW", "STOCK_OWNERSHIP", "STOCK_QUALITY", "STOCK_ADJUST", "SUPPLIER_MEMBER_MANAGE", "BUYER_MEMBER_MANAGE"].includes(permission)) {
    throw new StaffAuthorizationRejectedError();
  }
  const [session] = await tx.$queryRaw<Array<{ id: string; staffUserId: string; mfaVerifiedAt: Date; expiresAt: Date;
    revokedAt: Date | null }>>`
    SELECT id, "staffUserId", "mfaVerifiedAt", "expiresAt", "revokedAt"
    FROM "StaffSession" WHERE "tokenHash" = ${hashSessionToken(authorization.sessionToken)} FOR SHARE`;
  if (!session) throw new StaffAuthorizationRejectedError();
  const [staff] = await tx.$queryRaw<Array<{ id: string; status: string; role: string; commerceVersion: number;
    mfaEnforced: boolean; capabilities: string[] }>>`
    SELECT id, status::text AS status, role::text AS role, "commerceVersion", "mfaEnforced",
      ARRAY(SELECT p::text FROM unnest("commerceCapabilities") p) AS capabilities
    FROM "StaffUser" WHERE id = ${session.staffUserId} FOR SHARE`;
  const [credential] = await tx.$queryRaw<Array<{ verifiedAt: Date | null; enabledAt: Date | null }>>`
    SELECT "verifiedAt", "enabledAt" FROM "StaffMfaCredential" WHERE "staffUserId" = ${session.staffUserId} FOR SHARE`;
  const [owner] = permission === "PROCUREMENT_REVIEW"
    ? await tx.$queryRaw<Array<{ ownerUserId: string }>>`
        SELECT "ownerUserId" FROM "OwnerBootstrapState" WHERE id = 'initial-owner' FOR SHARE`
    : [];
  const ownerReviewAuthority = permission === "PROCUREMENT_REVIEW" &&
    owner?.ownerUserId === staff?.id && staff?.role === "OWNER";
  const now = await databaseClock(tx);
  if (!staff || staff.status !== "ACTIVE" || !staff.mfaEnforced ||
      (!staff.capabilities.includes(permission) && !ownerReviewAuthority) ||
      !credential?.verifiedAt || !credential.enabledAt || session.revokedAt || session.expiresAt <= now ||
      !isRecentMfaVerification(session.mfaVerifiedAt, now) || session.mfaVerifiedAt < credential.verifiedAt ||
      session.mfaVerifiedAt < credential.enabledAt || authorization.sessionId !== session.id ||
      authorization.staffUserId !== staff.id || authorization.staffVersion !== staff.commerceVersion) {
    throw new StaffAuthorizationRejectedError();
  }
  return { sessionId: session.id, sessionExpiresAt: session.expiresAt, staffUserId: staff.id,
    staffVersion: staff.commerceVersion, role: staff.role, mfaVerifiedAt: session.mfaVerifiedAt, checkedAt: now };
}

export async function assertStaffAuthorizationFresh(tx: Prisma.TransactionClient, actor: LockedStaff): Promise<Date> {
  const now = await databaseClock(tx);
  if (actor.sessionExpiresAt <= now || !isRecentMfaVerification(actor.mfaVerifiedAt, now)) throw new StaffAuthorizationRejectedError();
  return now;
}
