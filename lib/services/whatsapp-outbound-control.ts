import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { isVerifiedWhatsAppOwner, type WhatsAppOwnerSession } from "./whatsapp-owner-authorization";

// This is deliberately one control for the one approved channel, not a tenant model.
// Missing, damaged, or unreadable state is PAUSED. It never changes environment switches.
export const WHATSAPP_CONTROL_SCOPE = "whatsapp.outbound.control.v1";
export const WHATSAPP_CONTROL_KEY = "jata-foods-approved-channel";
const RECORD_VERSION = "jata-whatsapp-control-v1";
const LOCK_KEY = "WHATSAPP_OUTBOUND_CONTROL_V1";
const where = { scope_key: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY } };
export type WhatsAppControlState = "PAUSED" | "ACTIVE";
export type WhatsAppControlReason = "INCIDENT" | "MAINTENANCE" | "CONTROLLED_ACTIVATION" | "OTHER";

/** Held through the outbound network attempt, so an acknowledged pause orders after it. */
export async function lockWhatsAppOutboundForSend(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${LOCK_KEY}, 0)) IS NULL`);
}

async function lockWhatsAppOutboundForChange(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0)) IS NULL`);
}

export async function readWhatsAppOutboundControl(tx: Prisma.TransactionClient): Promise<WhatsAppControlState> {
  const record = await tx.idempotencyRecord.findUnique({ where, select: { requestHash: true, response: true, expiresAt: true } });
  const response = record?.response;
  if (!record || record.requestHash !== RECORD_VERSION || record.expiresAt !== null || !response ||
      typeof response !== "object" || Array.isArray(response) || response.state !== "ACTIVE") return "PAUSED";
  return "ACTIVE";
}

/** Lock the session, user and MFA credential so concurrent revocation is ordered with the change. */
async function lockAndAuthorizeOwner(tx: Prisma.TransactionClient, owner: WhatsAppOwnerSession, now: Date): Promise<boolean> {
  if (!owner.staffSessionId || !owner.actorStaffUserId) return false;
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffSession" WHERE "id" = ${owner.staffSessionId} FOR SHARE`);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffUser" WHERE "id" = ${owner.actorStaffUserId} FOR SHARE`);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StaffMfaCredential" WHERE "staffUserId" = ${owner.actorStaffUserId} FOR SHARE`);
  return isVerifiedWhatsAppOwner(tx, owner, now);
}

export class WhatsAppControlError extends Error {
  constructor() { super("WhatsApp outbound control unavailable"); this.name = "WhatsAppControlError"; }
}

/**
 * An owner explicitly changes only the database send gate; it cannot enable the
 * provider, worker, payments, dispatch, Meta configuration or the environment.
 * Inbound webhook/STOP ingestion and the worker are intentionally not paused.
 */
export async function setWhatsAppOutboundControl(
  db: PrismaClient,
  owner: WhatsAppOwnerSession,
  input: { state: WhatsAppControlState; reason: WhatsAppControlReason },
  now?: Date,
): Promise<{ state: WhatsAppControlState; changed: boolean }> {
  if ((input.state !== "ACTIVE" && input.state !== "PAUSED") ||
      !["INCIDENT", "MAINTENANCE", "CONTROLLED_ACTIVATION", "OTHER"].includes(input.reason)) throw new WhatsAppControlError();
  return db.$transaction(async (tx) => {
    if (!await lockAndAuthorizeOwner(tx, owner, now ?? new Date())) throw new WhatsAppControlError();
    await lockWhatsAppOutboundForChange(tx);
    const authorizedAt = now ?? new Date();
    if (!await isVerifiedWhatsAppOwner(tx, owner, authorizedAt)) throw new WhatsAppControlError();
    const previous = await readWhatsAppOutboundControl(tx);
    await tx.idempotencyRecord.upsert({
      where,
      create: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY, requestHash: RECORD_VERSION, response: { state: input.state } },
      update: { requestHash: RECORD_VERSION, response: { state: input.state }, expiresAt: null },
    });
    await tx.auditEvent.create({ data: {
      actorId: owner.actorStaffUserId, action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", entityType: "WhatsAppChannel",
      entityId: WHATSAPP_CONTROL_KEY, metadata: { previous, state: input.state, reason: input.reason }, createdAt: authorizedAt,
    } });
    return { state: input.state, changed: previous !== input.state };
  }, { maxWait: 5000, timeout: 25_000 });
}

/** Only the verified owner can read this control through the API. */
export async function getWhatsAppOutboundControl(db: PrismaClient, owner: WhatsAppOwnerSession, now = new Date()) {
  return db.$transaction(async (tx) => {
    if (!await lockAndAuthorizeOwner(tx, owner, now)) throw new WhatsAppControlError();
    return { state: await readWhatsAppOutboundControl(tx) };
  });
}
