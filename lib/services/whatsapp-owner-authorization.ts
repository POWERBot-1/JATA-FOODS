import { Prisma } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

export interface WhatsAppOwnerSession {
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
}

/**
 * Order a transaction with changes to the session, owner or MFA enrollment.
 * Callers must still authorize with the current time after any subsequent lock
 * wait. These shared locks end when the transaction commits, aborts or expires;
 * they cannot cancel a network request already sent to a provider.
 */
export async function lockWhatsAppOwnerRows(tx: Prisma.TransactionClient, input: WhatsAppOwnerSession): Promise<void> {
  if (!input.staffSessionId || !input.actorStaffUserId) return;
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffSession" WHERE "id" = ${input.staffSessionId} FOR SHARE`);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffUser" WHERE "id" = ${input.actorStaffUserId} FOR SHARE`);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffMfaCredential" WHERE "staffUserId" = ${input.actorStaffUserId} FOR SHARE`);
}

/** Recheck server-resolved session and owner role inside the operation's transaction. */
export async function isVerifiedWhatsAppOwner(tx: Prisma.TransactionClient, input: WhatsAppOwnerSession, now: Date): Promise<boolean> {
  if (!input.actorStaffUserId || !input.staffSessionId || !(input.mfaVerifiedAt instanceof Date) ||
      !isRecentMfaVerification(input.mfaVerifiedAt, now)) return false;
  const session = await tx.staffSession.findUnique({
    where: { id: input.staffSessionId },
    select: { staffUserId: true, mfaVerifiedAt: true, expiresAt: true, revokedAt: true },
  });
  if (!session || session.staffUserId !== input.actorStaffUserId || session.revokedAt ||
      session.expiresAt <= now || session.mfaVerifiedAt.getTime() !== input.mfaVerifiedAt.getTime()) return false;
  const actor = await tx.staffUser.findUnique({
    where: { id: input.actorStaffUserId },
    select: { status: true, role: true, mfaEnforced: true, mfaCredential: { select: { verifiedAt: true, enabledAt: true } } },
  });
  return !!actor && actor.status === "ACTIVE" && actor.role === "OWNER" && actor.mfaEnforced &&
    !!actor.mfaCredential?.verifiedAt && !!actor.mfaCredential.enabledAt &&
    input.mfaVerifiedAt >= actor.mfaCredential.verifiedAt && input.mfaVerifiedAt >= actor.mfaCredential.enabledAt;
}
