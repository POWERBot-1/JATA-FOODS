import type { Prisma } from "@/generated/prisma/client";
import { isRecentMfaVerification } from "./staff-sessions";

export interface WhatsAppOwnerSession {
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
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
